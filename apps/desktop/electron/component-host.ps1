param(
  [Parameter(Mandatory)][string]$Runtime,
  [Parameter(Mandatory)][string]$OpenSshDirectory,
  [Parameter(Mandatory)][int]$OwnerProcessId
)
$ErrorActionPreference = 'Stop'
$Runtime = [IO.Path]::GetFullPath($Runtime)
if ([IO.Path]::GetDirectoryName($Runtime) -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
    [IO.Path]::GetFileName($Runtime) -notlike 'cc-desk-tunnel-ssh-*') {
  throw 'Component runtime must be a client-allocated temporary directory.'
}
. (Join-Path $PSScriptRoot 'job-object.ps1')
if (-not ('ComponentHost' -as [type])) {
Add-Type -TypeDefinition ($JobObjectCSharp + "`n" + @'
public static class ComponentHost {
  public static int Run(string[] executables, string[] arguments, int ownerPid, string stopPath) {
    var job = JobObjectNative.CreateKillOnCloseJob();
    var processes = new IntPtr[executables.Length];
    IntPtr owner = IntPtr.Zero;
    var stopping = new CancellationTokenSource();
    Task watcher = null;
    try {
      owner = JobObjectNative.OpenProcess(JobObjectNative.Synchronize, false, ownerPid);
      if (owner == IntPtr.Zero) throw new Win32Exception();
      var waits = new Task[executables.Length + 1];
      var ownerHandle = owner;
      watcher = waits[executables.Length] = Task.Run(() => JobObjectNative.WatchOwner(ownerHandle, stopPath, stopping.Token));
      for (int index = 0; index < executables.Length; index++) {
        JobObjectNative.ProcessInfo info;
        try {
          info = JobObjectNative.StartInJob(
            job,
            executables[index],
            "\"" + executables[index] + "\" " + arguments[index],
            null,
            null,
            JobObjectNative.GetStdHandle(-10),
            JobObjectNative.GetStdHandle(-11),
            JobObjectNative.GetStdHandle(-12)
          );
        } catch (Win32Exception refused) {
          // Read by the client to tell the user which component the system would not start, and why.
          Console.Error.WriteLine("cc-desk-tunnel: cannot start " + Path.GetFileName(executables[index]) + " error " + refused.NativeErrorCode);
          throw;
        }
        processes[index] = info.process;
        var handle = info.process;
        waits[index] = Task.Run(() => {
          if (JobObjectNative.WaitForSingleObject(handle, JobObjectNative.Infinite) != 0) throw new Win32Exception();
        });
      }
      var completed = Task.WaitAny(waits);
      waits[completed].GetAwaiter().GetResult();
      if (completed >= executables.Length) return 0;
      uint code;
      if (!JobObjectNative.GetExitCodeProcess(processes[completed], out code)) throw new Win32Exception();
      Console.Error.WriteLine("cc-desk-tunnel: " + Path.GetFileName(executables[completed]) + " exited " + code);
      return code == 0 ? 1 : (int)code;
    } finally {
      JobObjectNative.CloseHandle(job);
      stopping.Cancel();
      if (watcher != null) watcher.GetAwaiter().GetResult();
      stopping.Dispose();
      if (owner != IntPtr.Zero) JobObjectNative.CloseHandle(owner);
      foreach (var handle in processes) {
        if (handle == IntPtr.Zero) continue;
        JobObjectNative.WaitForSingleObject(handle, 5000);
        JobObjectNative.CloseHandle(handle);
      }
    }
  }
}
'@)
}
# The bundled sshd under the name prepare-windows.ps1 gives it, which the system's settings for sshd.exe do not reach.
$executables = @((Join-Path $OpenSshDirectory 'ccdt-sshd.exe'))
$arguments = @("-D -e -f `"$(Join-Path $Runtime 'sshd_config')`"")
# sshd detaches its session process, so each command's cmd.exe would open a visible console on the user's desktop.
# This OpenSSH switch makes sshd create its children with CREATE_NO_WINDOW; it is set for this host's children only.
$env:SSH_TEST_ENVIRONMENT = '1'
# The service has Claude run PowerShell by this variable, which every command of the SSH service inherits: the
# one this host runs in, whichever others the computer has installed. The path of a command is not inherited;
# the SSH service makes it anew from the computer's settings.
$env:CC_DESK_TUNNEL_PWSH = [Environment]::ProcessPath
# OpenSSH hands the state of its descriptors to its own children in this variable. Started from inside an SSH
# session (a command Claude runs on this computer, such as the project's own tests), sshd would take the outer
# session's state for its own and never answer a connection once its error output is a pipe.
Get-ChildItem Env: | Where-Object Name -Like '*_POSIX_FD_STATE' | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
$code = 1
try {
  $code = [ComponentHost]::Run($executables, $arguments, $OwnerProcessId, (Join-Path $Runtime 'stop'))
} finally {
  # Runtime is allocated by the client, not supplied by a remote message.
  Remove-Item -LiteralPath $Runtime -Recurse -Force
}
exit $code
