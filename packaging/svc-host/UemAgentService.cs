// UEM agent service host.
//
// Why this exists: the SCM will only start a process that calls
// StartServiceCtrlDispatcher. node.exe is a console application and never calls it,
// so `sc create ... binPath= "C:\Program Files\nodejs\node.exe" ...` installs a
// service that fails with error 1053 and never runs. This is the standard fix and
// is the only reason this file exists; there is no other agent logic here.
//
// What it does and nothing more:
//   * resolve node.exe (Node MSI registry key, then PATH)
//   * refuse to start when node major < 22, the engines.node floor in
//     package.json, and say why in the log
//   * run `node <dir>\agent.mjs` with UEM_SERVER / UEM_ENROLLMENT_TOKEN /
//     UEM_STATE_DIR set, which are the only three env vars agent.mjs reads for
//     configuration (agent.mjs lines 25, 26 and 425)
//   * tee the child's stdout to a timestamped log file, because agent.mjs writes
//     no log of its own - its log() writes JSON to stdout, which the SCM discards
//   * exit the service when the child exits, so the restart-on-failure actions set
//     by install-agent.ps1 actually fire instead of the service reporting Running
//     with no process underneath it
//
// Build: see ..\build-msi.md
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using System.ServiceProcess;

namespace Uem.Agent
{
    internal sealed class UemAgentService : ServiceBase
    {
        internal const string RegKey = @"SOFTWARE\UEM\Agent";
        internal const int RequiredNodeMajor = 22;
        internal const long MaxLogBytes = 32L * 1024L * 1024L;

        private Process _child;
        private readonly ManualResetEventSlim _childExited = new ManualResetEventSlim(false);
        private StreamWriter _log;
        private string _logPath;

        protected override void OnStart(string[] args)
        {
            string script = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "agent.mjs");
            if (!File.Exists(script))
                throw new InvalidOperationException("agent.mjs not found next to the service host at " + script);

            string node = ResolveNode();
            Write("svc", "node=" + node + " script=" + script);
            RequireNodeMajor(node);

            string serverUrl = Reg("ServerUrl", "");
            string token = Reg("EnrollmentToken", "");
            string stateDir = Reg("StateDir", Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), @"UEM\state"));
            if (stateDir.Length == 0)
                throw new InvalidOperationException("StateDir is empty in HKLM\\" + RegKey);
            Directory.CreateDirectory(stateDir);

            // A blank token is not an error. agent.mjs reads UEM_ENROLLMENT_TOKEN
            // only when it holds no credential on disk, so an already-enrolled
            // machine restarts cleanly with the token cleared.
            if (token.Length == 0)
                Write("svc", "no enrollment token configured; will resume the existing credential if one is on disk");

            var psi = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "\"" + script + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = false,
                WorkingDirectory = Path.GetDirectoryName(script)
            };
            psi.EnvironmentVariables["UEM_SERVER"] = serverUrl;
            psi.EnvironmentVariables["UEM_ENROLLMENT_TOKEN"] = token;
            psi.EnvironmentVariables["UEM_STATE_DIR"] = stateDir;

            _child = new Process();
            _child.StartInfo = psi;
            _child.EnableRaisingEvents = true;
            _child.Exited += OnChildExited;
            _child.OutputDataReceived += OnChildLine;
            _child.ErrorDataReceived += OnChildLine;
            if (!_child.Start())
                throw new InvalidOperationException("failed to start " + node);
            _child.BeginOutputReadLine();
            _child.BeginErrorReadLine();
            Write("svc", "agent started pid=" + _child.Id + " server=" + serverUrl + " stateDir=" + stateDir);
        }

        protected override void OnStop()
        {
            Write("svc", "stop requested");
            KillChild();
            // agent.mjs has no shutdown hook, so it is killed outright. It only
            // writes its state file immediately after enrollment, so nothing is lost.
            if (!_childExited.Wait(TimeSpan.FromSeconds(20)))
                Write("svc", "WARNING child did not exit within 20s");
            CloseLog();
        }

        private void OnChildLine(object sender, DataReceivedEventArgs e)
        {
            if (e.Data != null)
                Write("agent", e.Data);
        }

        private void OnChildExited(object sender, EventArgs e)
        {
            int code = -1;
            try { code = _child.ExitCode; }
            catch (InvalidOperationException) { /* never started */ }
            _childExited.Set();
            Write("svc", "agent exited code=" + code.ToString(CultureInfo.InvariantCulture));
            // agent.mjs exits 2 when it has neither a credential nor a token. Either
            // way the service must stop, otherwise it stays Running with nothing
            // behind it and the restart-on-failure actions never trigger.
            try { Stop(); } catch (InvalidOperationException) { /* already stopping */ }
        }

        private void KillChild()
        {
            if (_child == null) return;
            try
            {
                // /T matters: the agent runs powershell.exe and installers as
                // grandchildren, and killing only node orphans those.
                var kpi = new ProcessStartInfo("taskkill.exe", "/PID " + _child.Id + " /T /F")
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (Process k = Process.Start(kpi)) k.WaitForExit(15000);
            }
            catch (Exception) { /* taskkill unavailable or denied */ }
            try { if (!_child.HasExited) _child.Kill(); }
            catch (Exception) { /* already gone */ }
        }

        // Node major version gate. Presence alone is not enough: the agent uses
        // AbortSignal.timeout, and node < 22 either lacks it or ships a version
        // without it unpolyfilled.
        private void RequireNodeMajor(string node)
        {
            string raw = RunCapture(node, "-p \"process.versions.node\"", 20000);
            if (raw == null)
                throw new InvalidOperationException("could not read the node version from " + node);
            string v = raw.Trim();
            if (v.StartsWith("v", StringComparison.OrdinalIgnoreCase)) v = v.Substring(1);
            int dot = v.IndexOf('.');
            string head = dot < 0 ? v : v.Substring(0, dot);
            int major;
            if (!int.TryParse(head, NumberStyles.Integer, CultureInfo.InvariantCulture, out major))
                throw new InvalidOperationException("unparseable node version '" + raw.Trim() + "'");
            if (major < RequiredNodeMajor)
                throw new InvalidOperationException(
                    "Node.js " + RequiredNodeMajor + " or newer is required (package.json engines.node); found " + v);
            Write("svc", "node version ok: " + v);
        }

        private static string RunCapture(string exe, string args, int timeoutMs)
        {
            try
            {
                var psi = new ProcessStartInfo(exe, args)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (Process p = Process.Start(psi))
                {
                    string outp = p.StandardOutput.ReadToEnd().Trim();
                    p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(timeoutMs)) { try { p.Kill(); } catch (Exception) { } return null; }
                    return outp;
                }
            }
            catch (Exception) { return null; }
        }

        private static string ResolveNode()
        {
            foreach (RegistryView view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
            {
                try
                {
                    using (RegistryKey b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                    using (RegistryKey k = b.OpenSubKey(@"SOFTWARE\Node.js"))
                    {
                        if (k == null) continue;
                        var dir = k.GetValue("InstallPath") as string;
                        if (String.IsNullOrEmpty(dir)) continue;
                        string exe = Path.Combine(dir, "node.exe");
                        if (File.Exists(exe)) return exe;
                    }
                }
                catch (Exception) { /* registry view not present on this host */ }
            }
            string onPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in onPath.Split(Path.PathSeparator))
            {
                if (dir.Length == 0) continue;
                try
                {
                    string exe = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(exe)) return exe;
                }
                catch (Exception) { continue; }
            }
            throw new FileNotFoundException(
                "node.exe not found. Install Node.js x64 version " + RequiredNodeMajor +
                " or newer from https://nodejs.org/ and restart the service.");
        }

        private static string Reg(string name, string fallback)
        {
            foreach (RegistryView view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
            {
                try
                {
                    using (RegistryKey b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                    using (RegistryKey k = b.OpenSubKey(RegKey))
                    {
                        if (k == null) continue;
                        var v = k.GetValue(name) as string;
                        if (!String.IsNullOrEmpty(v)) return v;
                    }
                }
                catch (Exception) { continue; }
            }
            return fallback;
        }

        // ---- log ----------------------------------------------------------
        // Opened lazily, held open for the life of the service. agent.mjs has no log
        // file of its own, so without this the agent runs blind.

        private void Write(string tag, string message)
        {
            try
            {
                if (_log == null)
                {
                    string dir = Reg("LogDir", Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), @"UEM\logs"));
                    _logPath = Path.Combine(dir, "agent.log");
                    Directory.CreateDirectory(dir);
                    Rotate();
                    _log = new StreamWriter(
                        new FileStream(_logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite),
                        new UTF8Encoding(false));
                    _log.AutoFlush = true;
                }
                _log.WriteLine("{0} [{1}] {2}",
                    DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture), tag, message);
            }
            catch (Exception)
            {
                // A log that cannot be written must not take the service down.
            }
        }

        private void Rotate()
        {
            try
            {
                var fi = new FileInfo(_logPath);
                if (!fi.Exists || fi.Length < MaxLogBytes) return;
                string old = _logPath + ".1";
                if (File.Exists(old)) File.Delete(old);
                File.Move(_logPath, old);
            }
            catch (Exception) { }
        }

        private void CloseLog()
        {
            try { if (_log != null) { _log.Flush(); _log.Dispose(); _log = null; } }
            catch (Exception) { }
        }

        internal static int Main(string[] args)
        {
            ServiceBase.Run(new UemAgentService());
            return 0;
        }
    }
}
