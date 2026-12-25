using System;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class FreePadApoBridge {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr OpenFileMapping(uint dwDesiredAccess, bool bInheritHandle, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr MapViewOfFile(IntPtr hFileMappingObject, uint dwDesiredAccess, uint dwFileOffsetHigh, uint dwFileOffsetLow, UIntPtr dwNumberOfBytesToMap);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool UnmapViewOfFile(IntPtr lpBaseAddress);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr OpenEvent(uint dwDesiredAccess, bool bInheritHandle, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetEvent(IntPtr hEvent);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    // ==========================================
    // WASAPI COM INTERFACES FOR DIRECT LOOPBACK
    // ==========================================
    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorComObject { }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        [PreserveSig]
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        [PreserveSig]
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        [PreserveSig]
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        [PreserveSig]
        int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    }

    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient {
        [PreserveSig]
        int Initialize(int shareMode, int streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, ref Guid audioSessionGuid);
        [PreserveSig]
        int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig]
        int GetStreamLatency(out long phnsLatency);
        [PreserveSig]
        int GetCurrentPadding(out uint pNumPaddingFrames);
        [PreserveSig]
        int IsFormatSupported(int shareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
        [PreserveSig]
        int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig]
        int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig]
        int Start();
        [PreserveSig]
        int Stop();
        [PreserveSig]
        int Reset();
        [PreserveSig]
        int SetEventHandle(IntPtr eventHandle);
        [PreserveSig]
        int GetService([In, MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient {
        [PreserveSig]
        int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        [PreserveSig]
        int ReleaseBuffer(uint numFramesRead);
        [PreserveSig]
        int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    const string PIPE_NAME = "freepad_apo";
    const int CHUNK_SIZE = 16 * 1024; // 16 KB = 4096 float samples = 85.33ms at 48kHz mono
    const int MAP_SIZE = 0x40034;

    class ApoSlot {
        public string Name;
        public IntPtr hMap;
        public IntPtr pView;
        public IntPtr hCallback;
        public IntPtr hControlCallback;
        public IntPtr hStopCallback;
        public int Channels = 1;
        public int SampleRate = 48000;
    }

    static System.Collections.Generic.List<ApoSlot> activeSlots = new System.Collections.Generic.List<ApoSlot>();
    static IntPtr hMap = IntPtr.Zero;
    static IntPtr pView = IntPtr.Zero;
    static IntPtr hCallback = IntPtr.Zero;
    static IntPtr hControlCallback = IntPtr.Zero;
    static IntPtr hStopCallback = IntPtr.Zero;
    static string foundMapName = "";
    static int apoChannels = 1;
    static int apoSampleRate = 48000;
    static volatile int currentSessionId = 0;
    static readonly object pcmLock = new object();

    // ==========================================
    // WASAPI INSTANT REPLAY BUFFER (30 SECONDS) - LOOPBACK & MICROPHONE
    // ==========================================
    static float[] replayRingL = null;
    static float[] replayRingR = null;
    static int replayCapacity = 0;
    static int replayWritePos = 0;
    static long replayTotalFrames = 0;
    static int replaySampleRate = 44100;
    static int replayChannels = 2;
    static volatile bool isReplayRunning = false;
    static Thread replayThread = null;
    static readonly object replayLock = new object();

    // WASAPI MICROPHONE CAPTURE BUFFER (30 SECONDS)
    static float[] micRingL = null;
    static float[] micRingR = null;
    static int micCapacity = 0;
    static int micWritePos = 0;
    static long micTotalFrames = 0;
    static int micSampleRate = 48000;
    static int micChannels = 1;
    static volatile bool isMicCaptureRunning = false;
    static Thread micThread = null;
    static readonly object micLock = new object();
    static volatile bool includeMicInClips = true; // Enabled by default (Fait par zioti)

    static string logFile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "FreePad", "apo_bridge.log");

    static void SafeLog(string msg) {
        try {
            Console.WriteLine(msg);
            string dir = Path.GetDirectoryName(logFile);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) {
                Directory.CreateDirectory(dir);
            }
            File.AppendAllText(logFile, DateTime.Now.ToString("s") + " " + msg + Environment.NewLine);
        } catch {}
    }

    static bool InitApo(bool forceScan = false) {
        // If we already have slots and not forcing full rescan, verify at least one is still alive
        if (!forceScan && activeSlots.Count > 0) {
            bool anyAlive = false;
            for (int i = activeSlots.Count - 1; i >= 0; i--) {
                IntPtr testHandle = OpenFileMapping(0x0002 | 0x0004, false, activeSlots[i].Name);
                if (testHandle != IntPtr.Zero) {
                    CloseHandle(testHandle);
                    anyAlive = true;
                } else {
                    // Mapping object was closed by audiodg (e.g. microphone stream closed or changed)
                    try {
                        if (activeSlots[i].pView != IntPtr.Zero) UnmapViewOfFile(activeSlots[i].pView);
                        if (activeSlots[i].hMap != IntPtr.Zero) CloseHandle(activeSlots[i].hMap);
                        if (activeSlots[i].hCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hCallback);
                        if (activeSlots[i].hControlCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hControlCallback);
                        if (activeSlots[i].hStopCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hStopCallback);
                    } catch {}
                    activeSlots.RemoveAt(i);
                }
            }
            if (anyAlive && activeSlots.Count > 0) return true;
        }

        // Clean any dead slots before scanning
        for (int i = activeSlots.Count - 1; i >= 0; i--) {
            IntPtr testHandle = OpenFileMapping(0x0002 | 0x0004, false, activeSlots[i].Name);
            if (testHandle != IntPtr.Zero) {
                CloseHandle(testHandle);
            } else {
                try {
                    if (activeSlots[i].pView != IntPtr.Zero) UnmapViewOfFile(activeSlots[i].pView);
                    if (activeSlots[i].hMap != IntPtr.Zero) CloseHandle(activeSlots[i].hMap);
                    if (activeSlots[i].hCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hCallback);
                    if (activeSlots[i].hControlCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hControlCallback);
                    if (activeSlots[i].hStopCallback != IntPtr.Zero) CloseHandle(activeSlots[i].hStopCallback);
                } catch {}
                activeSlots.RemoveAt(i);
            }
        }

        string[] suffixes = new string[] { "0", "1", "2", "3", "4", "5", "6", "7", "", "_0", "_1", "_2" };
        foreach (string s in suffixes) {
            string mapName = "Global\\UniteFxMappingObject1.8.0" + s;
            bool alreadyBound = false;
            for (int j = 0; j < activeSlots.Count; j++) {
                if (activeSlots[j].Name == mapName) { alreadyBound = true; break; }
            }
            if (alreadyBound) continue;

            IntPtr curMap = OpenFileMapping(0x0002 | 0x0004, false, mapName);
            if (curMap != IntPtr.Zero) {
                string cbName = "Global\\UniteFxCallback1.8.0" + s;
                string ccbName = "Global\\UniteFxControlCallback1.8.0" + s;
                string stopName = "Global\\UniteFxStopCallback1.8.0" + s;

                IntPtr cb = OpenEvent(0x0002, false, cbName);
                if (cb == IntPtr.Zero) cb = OpenEvent(0x0002 | 0x00100000, false, cbName);

                IntPtr ccb = OpenEvent(0x0002 | 0x00100000, false, ccbName);
                if (ccb == IntPtr.Zero) ccb = OpenEvent(0x0002, false, ccbName);

                IntPtr stopCb = OpenEvent(0x0002, false, stopName);

                IntPtr curView = MapViewOfFile(curMap, 0x0002 | 0x0004, 0, 0, new UIntPtr(MAP_SIZE));
                if (curView != IntPtr.Zero) {
                    var slot = new ApoSlot {
                        Name = mapName,
                        hMap = curMap,
                        pView = curView,
                        hCallback = cb,
                        hControlCallback = ccb,
                        hStopCallback = stopCb
                    };

                    int ch = Marshal.ReadInt32(curView, 20);
                    if (ch >= 1 && ch <= 8) slot.Channels = ch;

                    byte[] srBytes = new byte[4];
                    Marshal.Copy(new IntPtr(curView.ToInt64() + 32), srBytes, 0, 4);
                    float sr = BitConverter.ToSingle(srBytes, 0);
                    if (sr >= 8000 && sr <= 192000) slot.SampleRate = (int)sr;

                    activeSlots.Add(slot);
                    SafeLog("[FreePadApoBridge] Bound to " + mapName + " (SR=" + slot.SampleRate + ", CH=" + slot.Channels + ")");
                } else {
                    CloseHandle(curMap);
                }
            }
        }

        if (activeSlots.Count > 0) {
            hMap = activeSlots[0].hMap;
            pView = activeSlots[0].pView;
            hCallback = activeSlots[0].hCallback;
            hControlCallback = activeSlots[0].hControlCallback;
            hStopCallback = activeSlots[0].hStopCallback;
            apoSampleRate = activeSlots[0].SampleRate;
            apoChannels = activeSlots[0].Channels;
            foundMapName = activeSlots[0].Name + " (Total active slots: " + activeSlots.Count + ")";
            return true;
        }

        return false;
    }

    static void StopPlayback() {
        Interlocked.Increment(ref currentSessionId);
        for (int i = 0; i < activeSlots.Count; i++) {
            var slot = activeSlots[i];
            if (slot.hStopCallback != IntPtr.Zero) SetEvent(slot.hStopCallback);
            if (slot.pView != IntPtr.Zero) {
                Marshal.WriteInt32(slot.pView, 0x2C, 0);
                Marshal.WriteInt32(slot.pView, 0x30, 0);
            }
            if (slot.hCallback != IntPtr.Zero) SetEvent(slot.hCallback);
        }
    }

    static byte[] ExpandMonoFloatToChannels(byte[] monoData, int channels) {
        if (channels <= 1 || monoData == null || monoData.Length < 4) return monoData;
        int sampleCount = monoData.Length / 4;
        byte[] expanded = new byte[sampleCount * channels * 4];
        for (int i = 0; i < sampleCount; i++) {
            int srcOffset = i * 4;
            int dstBase = i * channels * 4;
            for (int c = 0; c < channels; c++) {
                Buffer.BlockCopy(monoData, srcOffset, expanded, dstBase + (c * 4), 4);
            }
        }
        return expanded;
    }

    static bool StreamPcmBytes(byte[] rawBytes, int sessionId) {
        if (!InitApo(true)) {
            for (int r = 0; r < 5 && activeSlots.Count == 0; r++) {
                Thread.Sleep(100);
                InitApo(true);
            }
            if (activeSlots.Count == 0) return false;
        }

        int targetChannels = Math.Max(1, apoChannels);
        byte[] streamBuffer = (targetChannels > 1) ? ExpandMonoFloatToChannels(rawBytes, targetChannels) : rawBytes;

        int bytesSent = 0;
        int total = streamBuffer.Length;
        int bytesPerSec = Math.Max(1, apoSampleRate * targetChannels * 4);
        int frameBytes = targetChannels * 4;
        System.Diagnostics.Stopwatch sw = new System.Diagnostics.Stopwatch();

        while (bytesSent < total && sessionId == currentSessionId) {
            int toSend = Math.Min(CHUNK_SIZE, total - bytesSent);
            toSend = (toSend / frameBytes) * frameBytes;
            if (toSend <= 0) toSend = frameBytes;

            double chunkSec = (double)toSend / bytesPerSec;
            int chunkExpectedMs = (int)(chunkSec * 1000.0);

            sw.Restart();

            // Send chunk to all active slots
            for (int i = 0; i < activeSlots.Count; i++) {
                var slot = activeSlots[i];
                try {
                    Marshal.Copy(streamBuffer, bytesSent, new IntPtr(slot.pView.ToInt64() + 0x34), toSend);
                    Marshal.WriteInt32(slot.pView, 0x30, toSend);
                    Marshal.WriteInt32(slot.pView, 0x2C, 1);
                    if (slot.hCallback != IntPtr.Zero) SetEvent(slot.hCallback);
                } catch {}
            }

            bytesSent += toSend;

            // Wait for at least one active slot to consume the audio (0x2C transitions to 0)
            int maxWaitMs = Math.Max(25, chunkExpectedMs + 35);
            while (sessionId == currentSessionId && sw.ElapsedMilliseconds < maxWaitMs) {
                bool anyConsumed = false;
                for (int i = 0; i < activeSlots.Count; i++) {
                    try {
                        if (Marshal.ReadInt32(activeSlots[i].pView, 0x2C) == 0) {
                            anyConsumed = true;
                            break;
                        }
                    } catch {}
                }
                if (anyConsumed) break;
                Thread.Sleep(2);
            }

            // Real-time pacing: ensure audio stream never rushes faster than real time
            long elapsed = sw.ElapsedMilliseconds;
            if (elapsed < chunkExpectedMs && sessionId == currentSessionId) {
                int sleepRest = (int)(chunkExpectedMs - elapsed);
                if (sleepRest > 0) Thread.Sleep(sleepRest);
            }
        }

        // Final cleanup
        for (int i = 0; i < activeSlots.Count; i++) {
            try {
                if (activeSlots[i].hCallback != IntPtr.Zero) SetEvent(activeSlots[i].hCallback);
            } catch {}
        }

        return sessionId == currentSessionId;
    }

    // ==========================================
    // WASAPI DIRECT SYSTEM & DISCORD RECORDER
    // ==========================================
    static void StartWasapiReplay() {
        lock (replayLock) {
            if (isReplayRunning) return;
            isReplayRunning = true;
            replayThread = new Thread(WasapiLoopbackWorker) {
                IsBackground = true,
                Name = "FreePadWasapiLoopback"
            };
            replayThread.Start();

            micThread = new Thread(WasapiMicWorker) {
                IsBackground = true,
                Name = "FreePadWasapiMic"
            };
            micThread.Start();
        }
    }

    static volatile int liveLoopbackSessionId = 0;

    class LiveLoopbackSource {
        public string RoleName;
        public string DeviceId;
        public int InputSampleRate = 48000;
        public volatile bool Running = false;
        private Thread _thread;
        private IMMDevice _device;
        private readonly object _ringLock = new object();
        private readonly float[] _ring = new float[16000 * 2]; // 2s max @ 16kHz mono
        private int _readPos = 0;
        private int _writePos = 0;
        private int _count = 0;
        private double _resamplePos = 0.0;
        private float _lastSample = 0f;

        public bool InitDevice(int role, string roleName) {
            RoleName = roleName;
            try {
                var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                IMMDevice dev;
                int hr = enumerator.GetDefaultAudioEndpoint(0 /* eRender */, role, out dev);
                if (hr != 0 || dev == null) {
                    SafeLog("[LiveLoopback:" + roleName + "] GetDefaultAudioEndpoint error 0x" + hr.ToString("X"));
                    return false;
                }
                string id = "";
                try { dev.GetId(out id); } catch {}
                DeviceId = id ?? "";
                _device = dev;
                return true;
            } catch (Exception ex) {
                SafeLog("[LiveLoopback:" + roleName + "] InitDevice error: " + ex.Message);
                return false;
            }
        }

        public void Start() {
            if (_device == null) return;
            Running = true;
            _thread = new Thread(Worker) { IsBackground = true, Name = "FreePadLiveLB_" + RoleName };
            _thread.Start();
        }

        public void Stop() {
            Running = false;
            try {
                if (_thread != null && _thread.IsAlive) _thread.Join(350);
            } catch {}
        }

        private void Push16k(float sample) {
            if (sample > 1f) sample = 1f;
            else if (sample < -1f) sample = -1f;
            lock (_ringLock) {
                if (_count >= _ring.Length) {
                    _readPos = (_readPos + 1) % _ring.Length;
                    _count--;
                }
                _ring[_writePos] = sample;
                _writePos = (_writePos + 1) % _ring.Length;
                _count++;
            }
        }

        public int ReadSamples(float[] dst, int requested) {
            lock (_ringLock) {
                // Keep live latency low: drop stale backlog above ~140ms (2240 samples)
                if (_count > 2240) {
                    int drop = _count - 1600;
                    _readPos = (_readPos + drop) % _ring.Length;
                    _count -= drop;
                }
                int take = Math.Min(requested, _count);
                for (int i = 0; i < take; i++) {
                    dst[i] = _ring[_readPos];
                    _readPos = (_readPos + 1) % _ring.Length;
                }
                _count -= take;
                for (int i = take; i < requested; i++) dst[i] = 0f;
                return take;
            }
        }

        private void Worker() {
            IAudioClient audioClient = null;
            IAudioCaptureClient capture = null;
            try {
                Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
                object clientObj;
                int hr = _device.Activate(ref iidAudioClient, 1, IntPtr.Zero, out clientObj);
                if (hr != 0 || clientObj == null) {
                    SafeLog("[LiveLoopback:" + RoleName + "] Activate error 0x" + hr.ToString("X"));
                    return;
                }
                audioClient = (IAudioClient)clientObj;
                IntPtr pMixFormat;
                hr = audioClient.GetMixFormat(out pMixFormat);
                if (hr != 0 || pMixFormat == IntPtr.Zero) {
                    SafeLog("[LiveLoopback:" + RoleName + "] GetMixFormat error 0x" + hr.ToString("X"));
                    return;
                }

                ushort formatTag = (ushort)Marshal.ReadInt16(pMixFormat, 0);
                short ch = Marshal.ReadInt16(pMixFormat, 2);
                int sr = Marshal.ReadInt32(pMixFormat, 4);
                short bits = Marshal.ReadInt16(pMixFormat, 14);
                bool isFloat = (formatTag == 3) || (formatTag == 0xFFFE && bits == 32);
                if (formatTag == 0xFFFE && bits == 32) {
                    // Check SubFormat first DWORD: 3 = IEEE_FLOAT, 1 = PCM
                    int subTag = Marshal.ReadInt32(pMixFormat, 24);
                    isFloat = (subTag == 3);
                }
                if (ch <= 0) ch = 2;
                if (sr <= 0) sr = 48000;
                InputSampleRate = sr;
                double step = (double)sr / 16000.0;

                SafeLog(string.Format("[LiveLoopback:{0}] Start CH={1} SR={2} Bits={3} Float={4} ID={5}",
                    RoleName, ch, sr, bits, isFloat, DeviceId));

                Guid sessionGuid = Guid.Empty;
                // 100ms buffer for responsive real-time capture
                hr = audioClient.Initialize(0 /* SHARED */, 0x00020000 /* LOOPBACK */, 1000000, 0, pMixFormat, ref sessionGuid);
                if (hr != 0) {
                    SafeLog("[LiveLoopback:" + RoleName + "] Initialize error 0x" + hr.ToString("X"));
                    return;
                }

                Guid iidCapture = new Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
                object captureObj;
                hr = audioClient.GetService(iidCapture, out captureObj);
                if (hr != 0 || captureObj == null) {
                    SafeLog("[LiveLoopback:" + RoleName + "] GetService error 0x" + hr.ToString("X"));
                    return;
                }
                capture = (IAudioCaptureClient)captureObj;
                hr = audioClient.Start();
                if (hr != 0) {
                    SafeLog("[LiveLoopback:" + RoleName + "] audioClient.Start error 0x" + hr.ToString("X"));
                    return;
                }

                while (Running) {
                    uint packetSize = 0;
                    hr = capture.GetNextPacketSize(out packetSize);
                    if (hr != 0) {
                        SafeLog("[LiveLoopback:" + RoleName + "] GetNextPacketSize error 0x" + hr.ToString("X"));
                        break;
                    }
                    if (packetSize == 0) {
                        Thread.Sleep(5);
                        continue;
                    }

                    while (packetSize > 0 && Running) {
                        IntPtr pData;
                        uint numFrames;
                        uint flags;
                        ulong devPos, qpcPos;
                        hr = capture.GetBuffer(out pData, out numFrames, out flags, out devPos, out qpcPos);
                        if (hr != 0) break;

                        bool isSilent = (flags & 1) != 0 || pData == IntPtr.Zero;
                        unsafe {
                            float* pFloat = isFloat && !isSilent ? (float*)pData.ToPointer() : null;
                            short* pShort = !isFloat && bits == 16 && !isSilent ? (short*)pData.ToPointer() : null;
                            for (uint i = 0; i < numFrames; i++) {
                                float mono = 0f;
                                if (!isSilent) {
                                    int baseIdx = (int)i * ch;
                                    if (pFloat != null) {
                                        if (ch == 8) {
                                            mono = (pFloat[baseIdx + 0] + pFloat[baseIdx + 1]) * 0.5f
                                                 + pFloat[baseIdx + 2] * 0.707f
                                                 + (pFloat[baseIdx + 4] + pFloat[baseIdx + 5] + pFloat[baseIdx + 6] + pFloat[baseIdx + 7]) * 0.35f;
                                            mono *= 0.65f;
                                        } else if (ch == 6) {
                                            mono = (pFloat[baseIdx + 0] + pFloat[baseIdx + 1]) * 0.5f
                                                 + pFloat[baseIdx + 2] * 0.707f
                                                 + (pFloat[baseIdx + 4] + pFloat[baseIdx + 5]) * 0.4f;
                                            mono *= 0.68f;
                                        } else if (ch == 2) {
                                            mono = (pFloat[baseIdx + 0] + pFloat[baseIdx + 1]) * 0.707f;
                                        } else if (ch == 1) {
                                            mono = pFloat[baseIdx];
                                        } else {
                                            float sum = 0f;
                                            for (int c = 0; c < ch; c++) sum += pFloat[baseIdx + c];
                                            mono = sum / ch;
                                        }
                                    } else if (pShort != null) {
                                        if (ch >= 2) {
                                            mono = ((pShort[baseIdx + 0] + pShort[baseIdx + 1]) / 32768f) * 0.707f;
                                        } else {
                                            mono = pShort[baseIdx] / 32768f;
                                        }
                                    }
                                }

                                // Smooth linear resampler from InputSampleRate -> 16000 Hz
                                while (_resamplePos < 1.0) {
                                    float interp = _lastSample + (mono - _lastSample) * (float)_resamplePos;
                                    Push16k(interp);
                                    _resamplePos += step;
                                }
                                _resamplePos -= 1.0;
                                _lastSample = mono;
                            }
                        }

                        capture.ReleaseBuffer(numFrames);
                        hr = capture.GetNextPacketSize(out packetSize);
                        if (hr != 0) break;
                    }
                }

                try { audioClient.Stop(); } catch {}
                SafeLog("[LiveLoopback:" + RoleName + "] Stopped.");
            } catch (Exception ex) {
                SafeLog("[LiveLoopback:" + RoleName + "] Worker exception: " + ex.Message);
            }
        }
    }

    static void HandleLiveLoopbackStream(NamedPipeServerStream server, StreamWriter writer) {
        int mySession = Interlocked.Increment(ref liveLoopbackSessionId);
        var sources = new System.Collections.Generic.List<LiveLoopbackSource>();
        try {
            var consoleSrc = new LiveLoopbackSource();
            if (consoleSrc.InitDevice(0 /* eConsole */, "Console")) {
                sources.Add(consoleSrc);
            }
            var commSrc = new LiveLoopbackSource();
            if (commSrc.InitDevice(2 /* eCommunications */, "Comm")) {
                bool isSame = sources.Count > 0
                    && !string.IsNullOrEmpty(sources[0].DeviceId)
                    && string.Equals(sources[0].DeviceId, commSrc.DeviceId, StringComparison.OrdinalIgnoreCase);
                if (!isSame) {
                    sources.Add(commSrc);
                }
            }

            if (sources.Count == 0) {
                writer.WriteLine("LOOPBACK_FAILED NO_DEVICE");
                writer.Flush();
                return;
            }

            foreach (var s in sources) s.Start();

            // Write header line, then raw little-endian Int16 PCM @ 16kHz mono (512 samples = 32ms per frame)
            writer.WriteLine("LOOPBACK_READY " + sources.Count + " 16000");
            writer.Flush();
            SafeLog("[LiveLoopback] Streaming started with " + sources.Count + " endpoint(s).");

            const int FRAME_SAMPLES = 512; // 32ms @ 16kHz
            float[] mix = new float[FRAME_SAMPLES];
            float[] tmp = new float[FRAME_SAMPLES];
            byte[] outBytes = new byte[FRAME_SAMPLES * 2];

            var sw = System.Diagnostics.Stopwatch.StartNew();
            long nextTickMs = 32;

            while (mySession == liveLoopbackSessionId && server.IsConnected) {
                Array.Clear(mix, 0, FRAME_SAMPLES);
                for (int sIdx = 0; sIdx < sources.Count; sIdx++) {
                    sources[sIdx].ReadSamples(tmp, FRAME_SAMPLES);
                    for (int i = 0; i < FRAME_SAMPLES; i++) {
                        mix[i] += tmp[i];
                    }
                }

                for (int i = 0; i < FRAME_SAMPLES; i++) {
                    float v = mix[i];
                    if (v > 1f) v = 1f;
                    else if (v < -1f) v = -1f;
                    short s = (short)(v < 0f ? v * 32768f : v * 32767f);
                    outBytes[i * 2] = (byte)(s & 0xFF);
                    outBytes[i * 2 + 1] = (byte)((s >> 8) & 0xFF);
                }

                server.Write(outBytes, 0, outBytes.Length);
                server.Flush();

                long waitMs = nextTickMs - sw.ElapsedMilliseconds;
                if (waitMs > 0) {
                    Thread.Sleep((int)waitMs);
                } else if (waitMs < -128) {
                    nextTickMs = sw.ElapsedMilliseconds;
                }
                nextTickMs += 32;
            }
        } catch (IOException) {
            SafeLog("[LiveLoopback] Client disconnected.");
        } catch (Exception ex) {
            SafeLog("[LiveLoopback] Stream error: " + ex.Message);
        } finally {
            foreach (var s in sources) s.Stop();
            SafeLog("[LiveLoopback] Streaming session ended.");
        }
    }

    static void StopWasapiReplay() {
        lock (replayLock) {
            isReplayRunning = false;
        }
    }

    static void WasapiLoopbackWorker() {
        SafeLog("[FreePadLoopback] Worker starting...");
        while (isReplayRunning) {
            try {
                var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                IMMDevice device;
                int hr = enumerator.GetDefaultAudioEndpoint(0 /* eRender */, 0 /* eConsole */, out device);
                if (hr != 0 || device == null) {
                    SafeLog("[FreePadLoopback] GetDefaultAudioEndpoint error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
                object clientObj;
                hr = device.Activate(ref iidAudioClient, 1, IntPtr.Zero, out clientObj);
                if (hr != 0 || clientObj == null) {
                    SafeLog("[FreePadLoopback] Activate IAudioClient error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                var audioClient = (IAudioClient)clientObj;
                IntPtr pMixFormat;
                audioClient.GetMixFormat(out pMixFormat);

                short ch = Marshal.ReadInt16(pMixFormat, 2);
                int sr = Marshal.ReadInt32(pMixFormat, 4);
                short bits = Marshal.ReadInt16(pMixFormat, 14);

                replayChannels = ch;
                replaySampleRate = sr;

                int bufferSeconds = 30;
                replayCapacity = sr * bufferSeconds;
                replayRingL = new float[replayCapacity];
                replayRingR = new float[replayCapacity];
                replayWritePos = 0;
                replayTotalFrames = 0;

                SafeLog(string.Format("[FreePadLoopback] Initializing WASAPI (CH={0}, SR={1}, Bits={2})...", ch, sr, bits));

                Guid sessionGuid = Guid.Empty;
                hr = audioClient.Initialize(0 /* SHARED */, 0x00020000 /* AUDCLNT_STREAMFLAGS_LOOPBACK */, 10000000 /* 1s */, 0, pMixFormat, ref sessionGuid);
                if (hr != 0) {
                    SafeLog("[FreePadLoopback] Initialize error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                Guid iidCapture = new Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
                object captureObj;
                hr = audioClient.GetService(iidCapture, out captureObj);
                if (hr != 0 || captureObj == null) {
                    SafeLog("[FreePadLoopback] GetService IAudioCaptureClient error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                var capture = (IAudioCaptureClient)captureObj;
                hr = audioClient.Start();
                if (hr != 0) {
                    SafeLog("[FreePadLoopback] audioClient.Start error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                SafeLog("[FreePadLoopback] Actively recording rolling 30s buffer!");

                while (isReplayRunning) {
                    uint packetSize;
                    hr = capture.GetNextPacketSize(out packetSize);
                    if (hr != 0 || packetSize == 0) {
                        Thread.Sleep(8);
                        continue;
                    }

                    IntPtr pData;
                    uint numFrames;
                    uint flags;
                    ulong devPos, qpcPos;
                    hr = capture.GetBuffer(out pData, out numFrames, out flags, out devPos, out qpcPos);
                    if (hr == 0 && pData != IntPtr.Zero) {
                        bool isSilent = (flags & 1) != 0;

                        unsafe {
                            float* pFloat = (float*)pData.ToPointer();
                            for (uint i = 0; i < numFrames; i++) {
                                float valL = 0f;
                                float valR = 0f;

                                if (!isSilent) {
                                    if (ch == 8) {
                                        float c0 = pFloat[i * 8 + 0];
                                        float c1 = pFloat[i * 8 + 1];
                                        float c2 = pFloat[i * 8 + 2];
                                        float c4 = pFloat[i * 8 + 4];
                                        float c5 = pFloat[i * 8 + 5];
                                        float c6 = pFloat[i * 8 + 6];
                                        float c7 = pFloat[i * 8 + 7];
                                        valL = (c0 + 0.707f * c2 + 0.707f * c4 + 0.707f * c6) * 0.75f;
                                        valR = (c1 + 0.707f * c2 + 0.707f * c5 + 0.707f * c7) * 0.75f;
                                    } else if (ch == 2) {
                                        valL = pFloat[i * 2 + 0];
                                        valR = pFloat[i * 2 + 1];
                                    } else {
                                        valL = pFloat[i];
                                        valR = pFloat[i];
                                    }
                                }

                                replayRingL[replayWritePos] = valL;
                                replayRingR[replayWritePos] = valR;
                                replayWritePos = (replayWritePos + 1) % replayCapacity;
                                replayTotalFrames++;
                            }
                        }

                        capture.ReleaseBuffer(numFrames);
                    }
                }

                audioClient.Stop();
                SafeLog("[FreePadLoopback] Worker stopped.");
            } catch (Exception ex) {
                SafeLog("[FreePadLoopback] Worker error: " + ex.Message);
                Thread.Sleep(2000);
            }
        }
    }

    // ==========================================
    // WASAPI MICROPHONE RECORDER (USER VOICE IN CLIPS - Fait par zioti)
    // ==========================================
    static void WasapiMicWorker() {
        SafeLog("[FreePadMicCapture] Worker starting...");
        while (isReplayRunning) {
            try {
                var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                IMMDevice micDevice = null;
                // Priority 1: eCommunications (Discord/VoIP assigned mic)
                int hr = enumerator.GetDefaultAudioEndpoint(1 /* eCapture */, 1 /* eCommunications */, out micDevice);
                if (hr != 0 || micDevice == null) {
                    // Priority 2: eConsole (Standard default mic)
                    hr = enumerator.GetDefaultAudioEndpoint(1 /* eCapture */, 0 /* eConsole */, out micDevice);
                }

                if (hr != 0 || micDevice == null) {
                    SafeLog("[FreePadMicCapture] GetDefaultAudioEndpoint error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
                object clientObj;
                hr = micDevice.Activate(ref iidAudioClient, 1, IntPtr.Zero, out clientObj);
                if (hr != 0 || clientObj == null) {
                    SafeLog("[FreePadMicCapture] Activate IAudioClient error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                var audioClient = (IAudioClient)clientObj;
                IntPtr pMixFormat;
                audioClient.GetMixFormat(out pMixFormat);

                short ch = Marshal.ReadInt16(pMixFormat, 2);
                int sr = Marshal.ReadInt32(pMixFormat, 4);
                short bits = Marshal.ReadInt16(pMixFormat, 14);

                lock (micLock) {
                    micChannels = ch;
                    micSampleRate = sr > 0 ? sr : 48000;
                    micCapacity = micSampleRate * 30; // 30s rolling buffer
                    micRingL = new float[micCapacity];
                    micRingR = new float[micCapacity];
                    micWritePos = 0;
                    micTotalFrames = 0;
                }

                SafeLog(string.Format("[FreePadMicCapture] Initializing WASAPI Mic (CH={0}, SR={1}, Bits={2})...", ch, sr, bits));

                Guid sessionGuid = Guid.Empty;
                hr = audioClient.Initialize(0 /* AUDCLNT_SHAREMODE_SHARED */, 0 /* NO LOOPBACK */, 10000000 /* 1s */, 0, pMixFormat, ref sessionGuid);
                if (hr != 0) {
                    SafeLog("[FreePadMicCapture] Initialize error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                Guid iidCapture = new Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
                object captureObj;
                hr = audioClient.GetService(iidCapture, out captureObj);
                if (hr != 0 || captureObj == null) {
                    SafeLog("[FreePadMicCapture] GetService IAudioCaptureClient error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                var capture = (IAudioCaptureClient)captureObj;
                hr = audioClient.Start();
                if (hr != 0) {
                    SafeLog("[FreePadMicCapture] audioClient.Start error 0x" + hr.ToString("X"));
                    Thread.Sleep(2000);
                    continue;
                }

                isMicCaptureRunning = true;
                SafeLog("[FreePadMicCapture] Actively recording rolling 30s mic buffer!");

                while (isReplayRunning) {
                    uint packetSize;
                    hr = capture.GetNextPacketSize(out packetSize);
                    if (hr != 0 || packetSize == 0) {
                        Thread.Sleep(8);
                        continue;
                    }

                    IntPtr pData;
                    uint numFrames;
                    uint flags;
                    ulong devPos, qpcPos;
                    hr = capture.GetBuffer(out pData, out numFrames, out flags, out devPos, out qpcPos);
                    if (hr == 0 && pData != IntPtr.Zero) {
                        bool isSilent = (flags & 1) != 0;

                        unsafe {
                            float* pFloat = (float*)pData.ToPointer();
                            lock (micLock) {
                                for (uint i = 0; i < numFrames; i++) {
                                    float valL = 0f;
                                    float valR = 0f;

                                    if (!isSilent) {
                                        if (ch >= 2) {
                                            valL = pFloat[i * ch + 0];
                                            valR = pFloat[i * ch + 1];
                                        } else {
                                            valL = pFloat[i];
                                            valR = pFloat[i];
                                        }
                                    }

                                    micRingL[micWritePos] = valL;
                                    micRingR[micWritePos] = valR;
                                    micWritePos = (micWritePos + 1) % micCapacity;
                                    micTotalFrames++;
                                }
                            }
                        }

                        capture.ReleaseBuffer(numFrames);
                    }
                }

                audioClient.Stop();
                isMicCaptureRunning = false;
                SafeLog("[FreePadMicCapture] Worker stopped.");
            } catch (Exception ex) {
                SafeLog("[FreePadMicCapture] Worker error: " + ex.Message);
                Thread.Sleep(2000);
            }
        }
    }

    static bool ClipReplayToWav(int seconds, string outWavPath, bool withMic = true) {
        lock (replayLock) {
            if (!isReplayRunning || replayRingL == null || replayTotalFrames == 0) {
                SafeLog("[FreePadLoopback] Clip error: Loopback not running or no frames yet");
                return false;
            }

            try {
                int sampleRate = replaySampleRate > 0 ? replaySampleRate : 44100;
                int requestedFrames = sampleRate * seconds;
                int framesToExtract = (int)Math.Min((long)requestedFrames, Math.Min(replayTotalFrames, (long)replayCapacity));

                if (framesToExtract < sampleRate / 2) {
                    SafeLog("[FreePadLoopback] Clip error: Less than 0.5s of audio available");
                    return false;
                }

                float[] sliceL = new float[framesToExtract];
                float[] sliceR = new float[framesToExtract];

                int readPos = (replayWritePos - framesToExtract + replayCapacity) % replayCapacity;
                for (int i = 0; i < framesToExtract; i++) {
                    sliceL[i] = replayRingL[readPos];
                    sliceR[i] = replayRingR[readPos];
                    readPos = (readPos + 1) % replayCapacity;
                }

                // Mix in User's Microphone if requested and available! (Fait par zioti)
                if (withMic && isMicCaptureRunning && micRingL != null && micTotalFrames > 0) {
                    lock (micLock) {
                        int mSr = micSampleRate > 0 ? micSampleRate : 48000;
                        long micMaxHistory = Math.Min(micTotalFrames, (long)micCapacity);

                        for (int i = 0; i < framesToExtract; i++) {
                            // Calculate time in seconds from the end of the clip (instant of F8)
                            int fromEnd = (framesToExtract - 1) - i;
                            int micOffsetFromEnd = (int)((double)fromEnd * (double)mSr / (double)sampleRate);

                            if (micOffsetFromEnd < micMaxHistory) {
                                int mPos = (micWritePos - 1 - micOffsetFromEnd);
                                while (mPos < 0) mPos += micCapacity;
                                mPos = mPos % micCapacity;

                                float micValL = micRingL[mPos];
                                float micValR = micRingR[mPos];

                                // Mix user mic directly with loopback (Discord/Game)
                                sliceL[i] += micValL;
                                sliceR[i] += micValR;
                            }
                        }
                        SafeLog(string.Format("[FreePadLoopback] Mixed microphone into clip (exact time-aligned, {0} frames)!", framesToExtract));
                    }
                }

                float peak = 0f;
                for (int i = 0; i < framesToExtract; i++) {
                    float absL = Math.Abs(sliceL[i]);
                    float absR = Math.Abs(sliceR[i]);
                    if (absL > peak) peak = absL;
                    if (absR > peak) peak = absR;
                }

                // Volume boost if the speech in Discord is quiet, plus brickwall limiter
                float gain = 1.0f;
                if (peak > 0.02f && peak < 0.85f) {
                    gain = Math.Min(2.5f, 0.92f / peak);
                } else if (peak > 1.0f) {
                    gain = 0.95f / peak;
                }

                string dir = Path.GetDirectoryName(outWavPath);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);

                using (FileStream fs = new FileStream(outWavPath, FileMode.Create, FileAccess.Write))
                using (BinaryWriter bw = new BinaryWriter(fs)) {
                    int numChannels = 2;
                    int bitsPerSample = 16;
                    short blockAlign = (short)(numChannels * (bitsPerSample / 8));
                    int byteRate = sampleRate * blockAlign;
                    int dataSize = framesToExtract * blockAlign;

                    bw.Write(Encoding.ASCII.GetBytes("RIFF"));
                    bw.Write(36 + dataSize);
                    bw.Write(Encoding.ASCII.GetBytes("WAVE"));

                    bw.Write(Encoding.ASCII.GetBytes("fmt "));
                    bw.Write(16);
                    bw.Write((short)1); // PCM
                    bw.Write((short)numChannels);
                    bw.Write(sampleRate);
                    bw.Write(byteRate);
                    bw.Write(blockAlign);
                    bw.Write((short)bitsPerSample);

                    bw.Write(Encoding.ASCII.GetBytes("data"));
                    bw.Write(dataSize);

                    for (int i = 0; i < framesToExtract; i++) {
                        float l = Math.Max(-1.0f, Math.Min(1.0f, sliceL[i] * gain));
                        float r = Math.Max(-1.0f, Math.Min(1.0f, sliceR[i] * gain));

                        short pcmL = (short)(l < 0 ? l * 32768f : l * 32767f);
                        short pcmR = (short)(r < 0 ? r * 32768f : r * 32767f);

                        bw.Write(pcmL);
                        bw.Write(pcmR);
                    }
                }

                SafeLog("[FreePadLoopback] Saved " + seconds + "s clip to " + outWavPath + " (withMic=" + withMic + ", " + new FileInfo(outWavPath).Length + " bytes)");
                return true;
            } catch (Exception ex) {
                SafeLog("[FreePadLoopback] Clip exception: " + ex.Message);
                return false;
            }
        }
    }

    static void HandleClient(object state) {
        NamedPipeServerStream server = (NamedPipeServerStream)state;
        try {
            using (StreamReader reader = new StreamReader(server, new UTF8Encoding(false)))
            using (StreamWriter writer = new StreamWriter(server, new UTF8Encoding(false)) { AutoFlush = true }) {
                while (server.IsConnected) {
                    string line = reader.ReadLine();
                    if (line == null) break;

                    line = line.Trim();
                    if (line == "PING") {
                        writer.WriteLine("PONG");
                    }
                    else if (line == "STATUS") {
                        bool ok = InitApo(true);
                        string json = string.Format(
                            "{{\"active\":{0},\"mapping\":\"{1}\",\"sampleRate\":{2},\"channels\":{3},\"slots\":{4}}}",
                            ok ? "true" : "false",
                            foundMapName.Replace("\\", "\\\\"),
                            apoSampleRate,
                            apoChannels,
                            activeSlots.Count
                        );
                        writer.WriteLine(json);
                    }
                    else if (line == "STOP") {
                        StopPlayback();
                        writer.WriteLine("STOPPED");
                    }
                    else if (line.StartsWith("SET_BLOCK_VOICE ")) {
                        int blockVal = int.Parse(line.Substring(16).Trim());
                        try {
                            using (var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Leppsoft\UniteFx", true)) {
                                if (key != null) {
                                    key.SetValue("FilterBlockVoice", blockVal, Microsoft.Win32.RegistryValueKind.DWord);
                                }
                            }
                        } catch (Exception ex) {
                            SafeLog("[FreePadApoBridge] Set FilterBlockVoice error: " + ex.Message);
                        }
                        for (int i = 0; i < activeSlots.Count; i++) {
                            if (activeSlots[i].hControlCallback != IntPtr.Zero) SetEvent(activeSlots[i].hControlCallback);
                        }
                        SafeLog("[FreePadApoBridge] FilterBlockVoice set to " + blockVal);
                        writer.WriteLine("OK");
                    }
                    else if (line == "START_VOICE_STREAM") {
                        writer.WriteLine("STREAM_READY");
                        SafeLog("[FreePadApoBridge] Persistent Voice Stream started");
                        byte[] lenBuf = new byte[4];
                        while (server.IsConnected) {
                            int r = 0;
                            while (r < 4) {
                                int n = server.Read(lenBuf, r, 4 - r);
                                if (n <= 0) break;
                                r += n;
                            }
                            if (r < 4) break;

                            int chunkLen = BitConverter.ToInt32(lenBuf, 0);
                            if (chunkLen <= 0 || chunkLen > 65536) break;

                            byte[] pcmData = new byte[chunkLen];
                            int readTotal = 0;
                            while (readTotal < chunkLen) {
                                int n = server.Read(pcmData, readTotal, chunkLen - readTotal);
                                if (n <= 0) break;
                                readTotal += n;
                            }
                            if (readTotal < chunkLen) break;

                            if (activeSlots.Count == 0) InitApo();

                            for (int i = 0; i < activeSlots.Count; i++) {
                                var slot = activeSlots[i];
                                try {
                                    int waitCount = 0;
                                    while (waitCount < 5 && Marshal.ReadInt32(slot.pView, 0x2C) != 0) {
                                        Thread.Sleep(1);
                                        waitCount++;
                                    }
                                    byte[] finalPcm = (slot.Channels > 1) ? ExpandMonoFloatToChannels(pcmData, slot.Channels) : pcmData;
                                    int finalLen = finalPcm.Length;
                                    Marshal.Copy(finalPcm, 0, new IntPtr(slot.pView.ToInt64() + 0x34), finalLen);
                                    Marshal.WriteInt32(slot.pView, 0x30, finalLen);
                                    Marshal.WriteInt32(slot.pView, 0x2C, 1);
                                    if (slot.hCallback != IntPtr.Zero) SetEvent(slot.hCallback);
                                } catch {}
                            }
                        }
                        SafeLog("[FreePadApoBridge] Persistent Voice Stream ended");
                        return;
                    }
                    else if (line == "STREAM_LOOPBACK") {
                        HandleLiveLoopbackStream(server, writer);
                        return;
                    }
                    else if (line == "START_REPLAY") {
                        StartWasapiReplay();
                        writer.WriteLine("REPLAY_STARTED");
                    }
                    else if (line == "STOP_REPLAY") {
                        StopWasapiReplay();
                        writer.WriteLine("REPLAY_STOPPED");
                    }
                    else if (line == "STATUS_REPLAY") {
                        double bufferedSec = (isReplayRunning && replaySampleRate > 0)
                            ? (double)Math.Min(replayTotalFrames, (long)replayCapacity) / replaySampleRate
                            : 0.0;
                        string json = string.Format(
                            "{{\"active\":{0},\"buffered\":{1:0.0},\"sampleRate\":{2},\"channels\":{3},\"includeMic\":{4},\"isMicActive\":{5}}}",
                            isReplayRunning ? "true" : "false",
                            bufferedSec.ToString("0.0", CultureInfo.InvariantCulture),
                            replaySampleRate,
                            replayChannels,
                            includeMicInClips ? "true" : "false",
                            isMicCaptureRunning ? "true" : "false"
                        );
                        writer.WriteLine(json);
                    }
                    else if (line.StartsWith("SET_REPLAY_INCLUDE_MIC ")) {
                        string arg = line.Substring(23).Trim();
                        includeMicInClips = (arg == "1" || arg.ToLower() == "true");
                        SafeLog("[FreePadApoBridge] includeMicInClips set to " + (includeMicInClips ? "1" : "0"));
                        writer.WriteLine("MIC_IN_REPLAY_SET " + (includeMicInClips ? "1" : "0"));
                    }
                    else if (line.StartsWith("CLIP_REPLAY ")) {
                        // Format: CLIP_REPLAY <seconds> <outputFilePath> [withMic] OR CLIP_REPLAY <seconds> <withMic> <outputFilePath>
                        string payload = line.Substring(12).Trim();
                        int sec = 5;
                        bool withMic = includeMicInClips;
                        string outPath = "";

                        int firstSpace = payload.IndexOf(' ');
                        if (firstSpace > 0) {
                            int.TryParse(payload.Substring(0, firstSpace), out sec);
                            payload = payload.Substring(firstSpace + 1).Trim();

                            // Check if next token is 0 or 1 (new format: CLIP_REPLAY <sec> <withMic> <path>)
                            if (payload.Length >= 2 && (payload[0] == '0' || payload[0] == '1') && payload[1] == ' ') {
                                withMic = (payload[0] == '1');
                                outPath = payload.Substring(2).Trim().Trim('"');
                            }
                            // Check if last token is " 0" or " 1" (format: CLIP_REPLAY <sec> <path> <withMic>)
                            else if (payload.EndsWith(" 1")) {
                                withMic = true;
                                outPath = payload.Substring(0, payload.Length - 2).Trim().Trim('"');
                            }
                            else if (payload.EndsWith(" 0")) {
                                withMic = false;
                                outPath = payload.Substring(0, payload.Length - 2).Trim().Trim('"');
                            }
                            else {
                                outPath = payload.Trim().Trim('"');
                            }
                        } else {
                            int.TryParse(payload, out sec);
                        }

                        bool ok = ClipReplayToWav(sec, outPath, withMic);
                        writer.WriteLine(ok ? "CLIP_OK " + outPath : "CLIP_FAILED");
                    }
                    else if (line.StartsWith("PLAY_PCM ")) {
                        int pcmLength = int.Parse(line.Substring(9).Trim());
                        byte[] pcmData = new byte[pcmLength];
                        int readTotal = 0;
                        while (readTotal < pcmLength) {
                            int r = server.Read(pcmData, readTotal, pcmLength - readTotal);
                            if (r <= 0) break;
                            readTotal += r;
                        }

                        int mySessionId = Interlocked.Increment(ref currentSessionId);
                        if (hCallback != IntPtr.Zero) SetEvent(hCallback);

                        lock (pcmLock) {
                            if (mySessionId != currentSessionId) {
                                writer.WriteLine("INTERRUPTED");
                                return;
                            }

                            if (pView != IntPtr.Zero) {
                                Marshal.WriteInt32(pView, 0x2C, 0);
                                Marshal.WriteInt32(pView, 0x30, 0);
                            }

                            bool res = StreamPcmBytes(pcmData, mySessionId);
                            writer.WriteLine(res ? "DONE" : "INTERRUPTED");
                        }
                    }
                    else if (line == "EXIT") {
                        writer.WriteLine("BYE");
                        Environment.Exit(0);
                        return;
                    }
                    else {
                        writer.WriteLine("UNKNOWN_CMD");
                    }
                }
            }
        } catch (Exception ex) {
            SafeLog("[FreePadApoBridge] Client handler exception: " + ex.Message);
        } finally {
            try {
                if (server.IsConnected) server.Disconnect();
            } catch {}
            try { server.Dispose(); } catch {}
        }
    }

    static void RunPipeServer() {
        SafeLog("[FreePadApoBridge] Multi-client Pipe Server listening on \\\\.\\pipe\\" + PIPE_NAME);
        InitApo();

        // Auto-start WASAPI loopback capture immediately so it's always ready!
        StartWasapiReplay();

        while (true) {
            try {
                NamedPipeServerStream server = new NamedPipeServerStream(
                    PIPE_NAME,
                    PipeDirection.InOut,
                    NamedPipeServerStream.MaxAllowedServerInstances,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous);

                server.WaitForConnection();
                ThreadPool.QueueUserWorkItem(HandleClient, server);
            } catch (Exception ex) {
                SafeLog("[FreePadApoBridge] Server loop exception: " + ex.Message);
                Thread.Sleep(100);
            }
        }
    }

    static void PlayTestTone(double durationSec, double freq) {
        if (!InitApo()) {
            SafeLog("Failed to initialize APO!");
            return;
        }

        int totalFrames = (int)(apoSampleRate * durationSec);
        float[] samples = new float[totalFrames * apoChannels];
        for (int i = 0; i < totalFrames; i++) {
            float val = (float)(Math.Sin(2.0 * Math.PI * freq * i / apoSampleRate) * 0.75);
            for (int ch = 0; ch < apoChannels; ch++) {
                samples[i * apoChannels + ch] = val;
            }
        }

        byte[] rawBytes = new byte[samples.Length * 4];
        Buffer.BlockCopy(samples, 0, rawBytes, 0, rawBytes.Length);

        SafeLog("Injecting " + durationSec + "s " + freq + "Hz tone (" + rawBytes.Length + " bytes)...");
        int mySessionId = Interlocked.Increment(ref currentSessionId);
        bool ok = false;
        lock (pcmLock) {
            ok = StreamPcmBytes(rawBytes, mySessionId);
        }
        SafeLog("Injection " + (ok ? "completed successfully!" : "stopped."));
    }

    static void Main(string[] args) {
        AppDomain.CurrentDomain.UnhandledException += (s, e) => {
            SafeLog("[FreePadApoBridge] UnhandledException: " + e.ExceptionObject.ToString());
        };

        if (args.Length > 0 && args[0] == "status") {
            bool ok = InitApo();
            SafeLog(string.Format("APO Active: {0}, Mapping: {1}, SampleRate: {2}, Channels: {3}",
                ok, foundMapName, apoSampleRate, apoChannels));
            return;
        }

        if (args.Length > 0 && args[0] == "tone") {
            double dur = args.Length > 1 ? double.Parse(args[1].Replace(',', '.'), CultureInfo.InvariantCulture) : 1.0;
            double freq = args.Length > 2 ? double.Parse(args[2].Replace(',', '.'), CultureInfo.InvariantCulture) : 440.0;
            PlayTestTone(dur, freq);
            return;
        }

        RunPipeServer();
    }
}
