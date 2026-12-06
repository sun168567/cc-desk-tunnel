$JobObjectCSharp = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class JobObjectNative {
  public const uint JobKillOnClose = 0x2000;
  public const uint CreateSuspended = 0x4;
  public const uint CreateUnicodeEnvironment = 0x400;
  public const uint CreateNoWindow = 0x08000000;
  public const uint Synchronize = 0x100000;
  public const uint Infinite = uint.MaxValue;
  public const uint WaitTimeout = 258;
  public const int StartUseStdHandles = 0x100;
  public const uint HandleFlagInherit = 0x1;
  public const uint GenericRead = 0x80000000;
  public const uint FileShareReadWrite = 0x3;
  public const uint OpenExisting = 3;

  [StructLayout(LayoutKind.Sequential)]
  public struct SecurityAttributes {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct StartupInfo {
    public int cb;
    public string reserved, desktop, title;
    public int x, y, xsize, ysize, xcount, ycount, fill, flags;
    public short show, reservedSize;
    public IntPtr reservedBytes, input, output, error;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct ProcessInfo {
    public IntPtr process, thread;
    public int pid, tid;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct BasicLimit {
    public long processTime, jobTime;
    public uint flags;
    public UIntPtr minimumWorkingSet, maximumWorkingSet;
    public uint activeProcesses;
    public UIntPtr affinity;
    public uint priority, scheduling;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IoCounters {
    public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct ExtendedLimit {
    public BasicLimit basic;
    public IoCounters io;
    public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct BasicAccounting {
    public long totalUserTime, totalKernelTime, periodUserTime, periodKernelTime;
    public uint totalPageFaults, totalProcesses, activeProcesses, terminatedProcesses;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int size, out int returnLength);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(
    string application,
    StringBuilder command,
    IntPtr processSecurity,
    IntPtr threadSecurity,
    bool inherit,
    uint flags,
    IntPtr environment,
    string cwd,
    ref StartupInfo startup,
    out ProcessInfo process
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CreatePipe(out IntPtr readPipe, out IntPtr writePipe, ref SecurityAttributes attrs, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateFile(
    string fileName,
    uint desiredAccess,
    uint shareMode,
    ref SecurityAttributes attrs,
    uint creationDisposition,
    uint flagsAndAttributes,
    IntPtr templateFile
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ReadFile(IntPtr handle, byte[] buffer, int count, out int read, IntPtr overlapped);

  public static IntPtr CreateKillOnCloseJob() {
    var job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var limits = new ExtendedLimit { basic = new BasicLimit { flags = JobKillOnClose } };
    var size = Marshal.SizeOf<ExtendedLimit>();
    var memory = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(limits, memory, false);
      if (!SetInformationJobObject(job, 9, memory, size)) throw new Win32Exception();
      return job;
    } catch {
      CloseHandle(job);
      throw;
    } finally {
      Marshal.FreeHGlobal(memory);
    }
  }

  public static uint ActiveProcessCount(IntPtr job) {
    var size = Marshal.SizeOf<BasicAccounting>();
    var memory = Marshal.AllocHGlobal(size);
    try {
      int returned;
      if (!QueryInformationJobObject(job, 1, memory, size, out returned)) return 0;
      var info = Marshal.PtrToStructure<BasicAccounting>(memory);
      return info.activeProcesses;
    } finally {
      Marshal.FreeHGlobal(memory);
    }
  }

  public static void WatchOwner(IntPtr ownerHandle, string stopPath, CancellationToken token) {
    while (!token.IsCancellationRequested && (string.IsNullOrEmpty(stopPath) || !File.Exists(stopPath))) {
      var state = WaitForSingleObject(ownerHandle, 250);
      if (state == 0) return;
      if (state != WaitTimeout) throw new Win32Exception();
    }
  }

  public static IntPtr BuildEnvironmentBlock(string[] entries) {
    if (entries == null) return IntPtr.Zero;
    var sorted = new List<string>(entries);
    sorted.Sort((a, b) => {
      int eqA = a.IndexOf('=', 1);
      int eqB = b.IndexOf('=', 1);
      string keyA = eqA > 0 ? a.Substring(0, eqA) : a;
      string keyB = eqB > 0 ? b.Substring(0, eqB) : b;
      return StringComparer.OrdinalIgnoreCase.Compare(keyA, keyB);
    });
    var sb = new StringBuilder();
    foreach (var entry in sorted) {
      if (string.IsNullOrEmpty(entry)) continue;
      sb.Append(entry).Append('\0');
    }
    sb.Append('\0');
    return Marshal.StringToHGlobalUni(sb.ToString());
  }

  // Starts a process suspended with CREATE_NO_WINDOW, places it into `job` before resuming its initial thread so no
  // child can escape the job, and returns the process handle and PID.
  public static ProcessInfo StartInJob(
    IntPtr job,
    string executable,
    string commandLine,
    string cwd,
    string[] environmentEntries,
    IntPtr input,
    IntPtr output,
    IntPtr error
  ) {
    var startup = new StartupInfo {
      cb = Marshal.SizeOf<StartupInfo>(),
      flags = StartUseStdHandles,
      input = input,
      output = output,
      error = error
    };
    var command = new StringBuilder(commandLine);
    uint flags = CreateNoWindow | CreateSuspended;
    IntPtr envBlock = IntPtr.Zero;
    if (environmentEntries != null) {
      envBlock = BuildEnvironmentBlock(environmentEntries);
      flags |= CreateUnicodeEnvironment;
    }
    ProcessInfo info;
    string appName = !string.IsNullOrEmpty(executable) && Path.IsPathRooted(executable) ? executable : null;
    try {
      if (!CreateProcess(appName, command, IntPtr.Zero, IntPtr.Zero, true, flags, envBlock, cwd, ref startup, out info)) {
        throw new Win32Exception();
      }
    } finally {
      if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
    }
    try {
      if (!AssignProcessToJobObject(job, info.process)) {
        var assignError = new Win32Exception();
        TerminateProcess(info.process, 1);
        CloseHandle(info.process);
        throw assignError;
      }
      if (ResumeThread(info.thread) == uint.MaxValue) {
        var resumeError = new Win32Exception();
        TerminateProcess(info.process, 1);
        CloseHandle(info.process);
        throw resumeError;
      }
    } finally {
      CloseHandle(info.thread);
    }
    return info;
  }
}
'@
