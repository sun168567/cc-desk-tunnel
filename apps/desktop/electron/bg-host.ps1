param(
  [Parameter(Mandatory)][string]$LogDirectory,
  [Parameter(Mandatory)][int]$OwnerProcessId
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required.' }
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$LogDirectory = [IO.Path]::GetFullPath($LogDirectory)
[IO.Directory]::CreateDirectory($LogDirectory) | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetAccessRuleProtection($true, $false)
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($LogDirectory), $security)

Get-ChildItem Env: | Where-Object Name -Like '*_POSIX_FD_STATE' | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }

. (Join-Path $PSScriptRoot 'job-object.ps1')

if (-not ('BgServiceHost' -as [type])) {
Add-Type -TypeDefinition ($JobObjectCSharp + "`n" + @'
public static class BgServiceHost {
  sealed class Entry {
    public string id;
    public int pid;
    public IntPtr job;
    public IntPtr process;
    public Task doneTask;
    public int jobClosed;
  }

  static readonly object SpawnLock = new object();
  static readonly object OutputLock = new object();
  static readonly ConcurrentDictionary<string, Entry> Active = new ConcurrentDictionary<string, Entry>();

  public static void ProtectStdHandles() {
    foreach (int kind in new int[] { -10, -11, -12 }) {
      var h = JobObjectNative.GetStdHandle(kind);
      if (h != IntPtr.Zero && h != new IntPtr(-1)) {
        JobObjectNative.SetHandleInformation(h, JobObjectNative.HandleFlagInherit, 0);
      }
    }
  }

  public static string EscapeJson(string value) {
    if (value == null) return "";
    var sb = new StringBuilder(value.Length + 8);
    foreach (char c in value) {
      switch (c) {
        case '\\': sb.Append("\\\\"); break;
        case '"': sb.Append("\\\""); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
          else sb.Append(c);
          break;
      }
    }
    return sb.ToString();
  }

  public static void Emit(string json) {
    lock (OutputLock) {
      Console.Out.WriteLine(json);
      Console.Out.Flush();
    }
  }

  static void PumpLogs(IntPtr readPipe, string logPath, long rotateBytes) {
    var buffer = new byte[16384];
    FileStream stream = null;
    try {
      while (true) {
        int read;
        bool ok = JobObjectNative.ReadFile(readPipe, buffer, buffer.Length, out read, IntPtr.Zero);
        if (!ok || read <= 0) break;
        if (stream == null) {
          stream = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
        }
        stream.Write(buffer, 0, read);
        stream.Flush();
        if (rotateBytes > 0 && stream.Length >= rotateBytes) {
          stream.Dispose();
          stream = null;
          File.Move(logPath, logPath + ".1", true);
        }
      }
    } catch {
      // Pipe closed or disk full; process lifecycle continues independently.
    } finally {
      if (stream != null) {
        try { stream.Flush(); stream.Dispose(); } catch {}
      }
      JobObjectNative.CloseHandle(readPipe);
    }
  }

  static void CloseEntryJob(Entry entry) {
    if (Interlocked.Exchange(ref entry.jobClosed, 1) == 0 && entry.job != IntPtr.Zero) {
      JobObjectNative.TerminateJobObject(entry.job, 1);
      JobObjectNative.CloseHandle(entry.job);
    }
  }

  public static void StartService(
    string id,
    string executable,
    string commandLine,
    string cwd,
    string[] envEntries,
    string logPath,
    long rotateBytes
  ) {
    IntPtr job = IntPtr.Zero;
    IntPtr readPipe = IntPtr.Zero;
    IntPtr writePipe = IntPtr.Zero;
    IntPtr nulHandle = IntPtr.Zero;
    JobObjectNative.ProcessInfo info;
    try {
      job = JobObjectNative.CreateKillOnCloseJob();
      lock (SpawnLock) {
        var inheritable = new JobObjectNative.SecurityAttributes {
          nLength = Marshal.SizeOf<JobObjectNative.SecurityAttributes>(),
          lpSecurityDescriptor = IntPtr.Zero,
          bInheritHandle = true
        };
        nulHandle = JobObjectNative.CreateFile(
          "NUL",
          JobObjectNative.GenericRead,
          JobObjectNative.FileShareReadWrite,
          ref inheritable,
          JobObjectNative.OpenExisting,
          0,
          IntPtr.Zero
        );
        if (nulHandle == new IntPtr(-1) || nulHandle == IntPtr.Zero) throw new Win32Exception();
        if (!JobObjectNative.CreatePipe(out readPipe, out writePipe, ref inheritable, 0)) throw new Win32Exception();
        if (!JobObjectNative.SetHandleInformation(readPipe, JobObjectNative.HandleFlagInherit, 0)) throw new Win32Exception();
        info = JobObjectNative.StartInJob(job, executable, commandLine, cwd, envEntries, nulHandle, writePipe, writePipe);
        JobObjectNative.CloseHandle(writePipe);
        writePipe = IntPtr.Zero;
        JobObjectNative.CloseHandle(nulHandle);
        nulHandle = IntPtr.Zero;
      }
    } catch (Exception ex) {
      if (writePipe != IntPtr.Zero) JobObjectNative.CloseHandle(writePipe);
      if (readPipe != IntPtr.Zero) JobObjectNative.CloseHandle(readPipe);
      if (nulHandle != IntPtr.Zero && nulHandle != new IntPtr(-1)) JobObjectNative.CloseHandle(nulHandle);
      if (job != IntPtr.Zero) JobObjectNative.CloseHandle(job);
      Emit("{\"type\":\"started\",\"id\":\"" + EscapeJson(id) + "\",\"ok\":false,\"error\":\"" + EscapeJson(ex.Message) + "\"}");
      return;
    }

    var entry = new Entry {
      id = id,
      pid = info.pid,
      job = job,
      process = info.process
    };
    Active[id] = entry;
    var pumpTask = Task.Run(() => PumpLogs(readPipe, logPath, rotateBytes));
    entry.doneTask = Task.Run(() => {
      int exitCode = 1;
      try {
        JobObjectNative.WaitForSingleObject(entry.process, JobObjectNative.Infinite);
        uint rawCode;
        if (JobObjectNative.GetExitCodeProcess(entry.process, out rawCode)) {
          exitCode = unchecked((int)rawCode);
        }
      } finally {
        // Reclaim any lingering background descendants in this service's job so output pipes close promptly.
        CloseEntryJob(entry);
        JobObjectNative.CloseHandle(entry.process);
        try { pumpTask.Wait(3000); } catch {}
        Entry removed;
        Active.TryRemove(id, out removed);
        Emit("{\"type\":\"exited\",\"id\":\"" + EscapeJson(id) + "\",\"exitCode\":" + exitCode + "}");
      }
    });
    Emit("{\"type\":\"started\",\"id\":\"" + EscapeJson(id) + "\",\"ok\":true,\"pid\":" + info.pid + "}");
  }

  static void StopOne(Entry entry, int graceMs) {
    if (entry == null) return;
    if (graceMs > 0 && Volatile.Read(ref entry.jobClosed) == 0) {
      try {
        var psi = new ProcessStartInfo {
          FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
          Arguments = "/PID " + entry.pid + " /T",
          CreateNoWindow = true,
          UseShellExecute = false,
          RedirectStandardOutput = true,
          RedirectStandardError = true
        };
        using (var killer = Process.Start(psi)) {
          if (killer != null) killer.WaitForExit(1500);
        }
      } catch {}
      var sw = Stopwatch.StartNew();
      while (sw.ElapsedMilliseconds < graceMs && Volatile.Read(ref entry.jobClosed) == 0) {
        if (JobObjectNative.ActiveProcessCount(entry.job) == 0) break;
        Thread.Sleep(50);
      }
    }
    if (Volatile.Read(ref entry.jobClosed) == 0) {
      JobObjectNative.TerminateJobObject(entry.job, 1);
    }
    try {
      if (entry.doneTask != null) entry.doneTask.Wait(5000);
    } catch {}
  }

  public static void RequestStop(string reqId, string id, int graceMs) {
    Task.Run(() => {
      Entry entry;
      if (Active.TryGetValue(id, out entry)) {
        StopOne(entry, graceMs);
      }
      Emit("{\"type\":\"stopped\",\"reqId\":\"" + EscapeJson(reqId) + "\",\"ok\":true}");
    });
  }

  public static void ShutdownAll(int graceMs) {
    var tasks = new System.Collections.Generic.List<Task>();
    foreach (var kv in Active) {
      var entry = kv.Value;
      tasks.Add(Task.Run(() => StopOne(entry, graceMs)));
    }
    try { Task.WhenAll(tasks).Wait(Math.Max(graceMs + 3000, 5000)); } catch {}
  }
}
'@)
}

[BgServiceHost]::ProtectStdHandles()
$owner = [JobObjectNative]::OpenProcess([JobObjectNative]::Synchronize, $false, $OwnerProcessId)
if ($owner -eq [IntPtr]::Zero) { throw 'Owner process is not running.' }
$stopping = [Threading.CancellationTokenSource]::new()
$null = [Threading.Tasks.Task]::Run([Action]{
  try {
    [JobObjectNative]::WatchOwner($owner, '', $stopping.Token)
    if (-not $stopping.IsCancellationRequested) {
      [BgServiceHost]::ShutdownAll(0)
      [Environment]::Exit(0)
    }
  } catch {
    [Environment]::Exit(1)
  }
})

[BgServiceHost]::Emit('{"type":"ready"}')
try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $cmd = $line | ConvertFrom-Json
    switch ($cmd.action) {
      'start' {
        $envArray = if ($null -ne $cmd.env) { [string[]]@($cmd.env) } else { $null }
        $exePath = [string]$cmd.executable
        if ($exePath -ieq 'pwsh.exe' -or $exePath -ieq 'pwsh') { $exePath = [Environment]::ProcessPath }
        [BgServiceHost]::StartService(
          [string]$cmd.id,
          $exePath,
          [string]$cmd.commandLine,
          [string]$cmd.cwd,
          $envArray,
          [string]$cmd.logPath,
          [long]$cmd.rotateBytes
        )
      }
      'stop' {
        [BgServiceHost]::RequestStop([string]$cmd.reqId, [string]$cmd.id, [int]$cmd.graceMs)
      }
      'shutdown' {
        [BgServiceHost]::ShutdownAll([int]$cmd.graceMs)
        [BgServiceHost]::Emit("{\`"type\`":\`"shutdown\`",\`"reqId\`":\`"$([BgServiceHost]::EscapeJson([string]$cmd.reqId))\`"}")
        break
      }
    }
  }
} finally {
  $stopping.Cancel()
  [BgServiceHost]::ShutdownAll(1000)
  [JobObjectNative]::CloseHandle($owner)
}
