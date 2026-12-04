# Test-only supervisor. Put the observer in a job before releasing its startup
# gate; detached descendants inherit the job even after their parent exits.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Runtime.InteropServices;
public sealed class ObserverJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)]
  struct Completion { public IntPtr Key, Port; }
  [StructLayout(LayoutKind.Sequential)]
  struct Basic {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr Minimum, Maximum;
    public uint Active;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Counters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public Basic Basic;
    public Counters Io;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint threads);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr data, uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, out int length);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  IntPtr job, port;
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  void Configure<T>(int kind, T value) {
    int size = Marshal.SizeOf(typeof(T));
    IntPtr data = Marshal.AllocHGlobal(size);
    try { Marshal.StructureToPtr(value, data, false); Check(SetInformationJobObject(job, kind, data, size)); }
    finally { Marshal.FreeHGlobal(data); }
  }
  public ObserverJob() {
    try {
      job = CreateJobObject(IntPtr.Zero, null); Check(job != IntPtr.Zero);
      port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1); Check(port != IntPtr.Zero);
      Configure(7, new Completion { Port = port });
      // Killing the supervisor on a harness timeout must not orphan workers.
      Configure(9, new Limits { Basic = new Basic { Flags = 0x2000 } });
    } catch { Dispose(); throw; }
  }
  public void Assign(Process process) { Check(AssignProcessToJobObject(job, process.Handle)); }
  public void Wait(int milliseconds) {
    Stopwatch timer = Stopwatch.StartNew();
    while (timer.ElapsedMilliseconds < milliseconds) {
      uint message; IntPtr key, data;
      Check(GetQueuedCompletionStatus(port, out message, out key, out data,
        (uint)(milliseconds - timer.ElapsedMilliseconds)));
      if (message == 4) return; // JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO
    }
    throw new TimeoutException("Observer descendants did not exit");
  }
  // Fixed metadata only: never inspect command lines, environment or output.
  public static string ProcessMetadata(Process process) {
    string metadata = "pid=" + process.Id;
    try {
      bool exited = process.HasExited;
      metadata += " exited=" + (exited ? "true" : "false");
      if (exited) metadata += " exitCode=" + process.ExitCode + " exitTime=" +
        process.ExitTime.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
    } catch (Exception error) { metadata += " unavailable=" + error.HResult; }
    return metadata;
  }
  public string Diagnostics() {
    StringBuilder result = new StringBuilder();
    // Accounting is four LARGE_INTEGERs followed by four DWORDs.
    IntPtr accounting = Marshal.AllocHGlobal(48);
    try {
      int length;
      if (QueryInformationJobObject(job, 1, accounting, 48, out length)) {
        result.AppendLine("observer-job active=" + Marshal.ReadInt32(accounting, 40) +
          " total=" + Marshal.ReadInt32(accounting, 36) +
          " terminated=" + Marshal.ReadInt32(accounting, 44));
      } else result.AppendLine("observer-job queryError=" + Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(accounting); }
    // Bounded snapshot of this job only. Report partial lists if it grows past
    // capacity (ERROR_MORE_DATA); diagnostics never retry or delay cleanup.
    const int capacity = 4096;
    int size = 8 + capacity * IntPtr.Size;
    IntPtr members = Marshal.AllocHGlobal(size);
    try {
      Marshal.WriteInt32(members, 0, 0); Marshal.WriteInt32(members, 4, 0);
      int length;
      bool ok = QueryInformationJobObject(job, 3, members, size, out length);
      int error = ok ? 0 : Marshal.GetLastWin32Error();
      if (!ok) result.AppendLine("observer-members queryError=" + error);
      if (ok || error == 234) {
        int count = Math.Min(capacity, Math.Max(0, Marshal.ReadInt32(members, 4)));
        for (int index = 0; index < count; index++) {
          long pid = Marshal.ReadIntPtr(members, 8 + index * IntPtr.Size).ToInt64();
          try {
            using (Process process = Process.GetProcessById(checked((int)pid)))
              result.AppendLine("observer-member " + ProcessMetadata(process));
          } catch (Exception unavailable) {
            result.AppendLine("observer-member pid=" + pid + " unavailable=" + unavailable.HResult);
          }
        }
      }
    } finally { Marshal.FreeHGlobal(members); }
    return result.ToString();
  }
  public void Dispose() {
    if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
    if (port != IntPtr.Zero) { CloseHandle(port); port = IntPtr.Zero; }
  }
}
'@
$job = $null
$child = $null
$gate = $null
$phases = New-Object 'System.Collections.Generic.List[string]'
function Record-Phase([string]$phase) {
  $phases.Add('observer-phase timestamp=' + [DateTime]::UtcNow.ToString('o') + ' phase=' + $phase)
}
try {
  $request = [Console]::In.ReadLine() | ConvertFrom-Json
  $gateName = 'Local\foom-observer-test-' + [Guid]::NewGuid().ToString('N')
  $gate = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, $gateName)
  $job = New-Object ObserverJob
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $PSHOME + '\powershell.exe'
  # Event and gate name are environment data, never interpolated PowerShell code.
  $command = @'
$gate = [System.Threading.EventWaitHandle]::OpenExisting($env:FOOM_TEST_GATE)
$null = $gate.WaitOne()
$gate.Dispose()
$timer = [System.Diagnostics.Stopwatch]::StartNew()
try {
  & ./observer.ps1 $env:FOOM_TEST_EVENT
} finally {
  [Console]::Error.WriteLine('observer-script-us=' + [long]($timer.Elapsed.TotalMilliseconds * 1000))
}
exit $LASTEXITCODE
'@
  $encodedCommand = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($command))
  $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encodedCommand
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $start.EnvironmentVariables['FOOM_TEST_GATE'] = $gateName
  $start.EnvironmentVariables['FOOM_TEST_EVENT'] = $request.event
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $child = [System.Diagnostics.Process]::Start($start)
  Record-Phase 'parent-start'
  try { $job.Assign($child) } catch { $child.Kill(); $child.WaitForExit(); throw }
  $null = $gate.Set()
  $output = $child.StandardOutput.ReadToEndAsync()
  $errors = $child.StandardError.ReadToEndAsync()
  if ($null -ne $request.input) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$request.input)
    $child.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $child.StandardInput.Close()
  }
  if (!$child.WaitForExit($request.deadline)) { throw 'Observer parent did not exit' }
  Record-Phase 'parent-exit'
  # Test-only delay proves that a late supervisor observation cannot extend the
  # product measurement. The OS timestamps include cold shell startup and the
  # startup gate, but exclude Process.Start overhead and supervisor scheduling
  # after the observer has exited. Product-deadline tests use this lifetime.
  # Counter-failure tests also get a separate monotonic script duration.
  if ($request.observationDelay -gt 0) { Start-Sleep -Milliseconds $request.observationDelay }
  $observedElapsed = $timer.ElapsedMilliseconds
  $elapsed = ($child.ExitTime - $child.StartTime).TotalMilliseconds
  if ($child.ExitCode -ne 0) { throw ('Observer exit code: ' + $child.ExitCode) }
  # Publish the parent's result immediately, before waiting for descendants.
  $stderr = $errors.GetAwaiter().GetResult()
  if ($stderr -notmatch '(?m)^observer-script-us=(\d+)\r?$') { throw 'Observer script timing missing' }
  $scriptElapsed = [long]$Matches[1] / 1000
  $stderr = $stderr -replace '(?m)^observer-script-us=\d+\r?\n', ''
  [Console]::Out.WriteLine((@{ stdout = $output.GetAwaiter().GetResult(); stderr = $stderr; elapsed = $elapsed; observedElapsed = $observedElapsed; scriptElapsed = $scriptElapsed } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Record-Phase 'parent-result'
  Record-Phase 'drain-start'
  try { $job.Wait($request.deadline) } catch { Record-Phase 'drain-failed'; throw }
  Record-Phase 'drain-complete'
} catch {
  # Preserve the original failure even if a process exits during the snapshot.
  $failure = $_
  foreach ($phase in $phases) { [Console]::Error.WriteLine($phase) }
  if ($child) {
    try { [Console]::Error.WriteLine('observer-parent ' + [ObserverJob]::ProcessMetadata($child)) }
    catch { [Console]::Error.WriteLine('observer-parent unavailable') }
  }
  if ($job) {
    try { [Console]::Error.Write($job.Diagnostics()) }
    catch { [Console]::Error.WriteLine('observer-job unavailable') }
  }
  [Console]::Error.WriteLine($failure)
  exit 1
}
finally {
  if ($job) { $job.Dispose() }
  if ($child) { $child.Dispose() }
  if ($gate) { $gate.Dispose() }
}
