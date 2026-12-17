using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace TerminalV.Extensions;

/// <summary>
/// Manages the out-of-process extension host (`--extensions-host`) for the desktop app.
/// Mirrors VS Code's Extension Host model: stopping the child process unlocks all extension DLLs
/// so staged updates and folder changes apply cleanly via "Restart Extensions" without restarting TerminalV.
/// </summary>
internal sealed class ExtensionHostController
{
    private readonly string _dataRoot;
    private readonly Action<object> _post;
    private readonly Action<string, string> _log;
    private readonly Action<IReadOnlyList<string>, IReadOnlyList<(string Host, string Directory)>>? _onUiMappingsChanged;
    private readonly string? _updateBaseUrl;
    private readonly string? _hostEntryAssembly;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly object _stateGate = new();
    private HostSession? _session;
    private Task _startupTask;
    private IReadOnlyList<(string Host, string Directory)> _mappings;
    private int _generation;
    private bool _stopping;

    public string DirectoryPath { get; }
    public IReadOnlyList<(string Host, string Directory)> UiMappings
    {
        get { lock (_stateGate) return _mappings; }
    }

    public ExtensionHostController(
        string directory,
        string dataRoot,
        Action<object> post,
        Action<string, string> log,
        Action<IReadOnlyList<string>, IReadOnlyList<(string Host, string Directory)>>? onUiMappingsChanged = null,
        string? updateBaseUrl = null,
        string? hostEntryAssembly = null)
    {
        DirectoryPath = directory;
        _dataRoot = dataRoot;
        _post = post;
        _log = log;
        _onUiMappingsChanged = onUiMappingsChanged;
        _updateBaseUrl = updateBaseUrl;
        _hostEntryAssembly = hostEntryAssembly;

        Directory.CreateDirectory(directory);
        ApplyPendingAndCleanup();
        _mappings = ExtensionManager.ScanUiMappings(directory, _generation);
        _startupTask = StartSessionAsync(CancellationToken.None);
    }

    public async Task HandleAsync(string type, string? id, string? requestId, string? method,
        JsonElement? args, bool enabled)
    {
        if (string.IsNullOrWhiteSpace(requestId)) return;
        try
        {
            if (_stopping) throw new InvalidOperationException("Extensions are stopping.");

            if (type == "extensions:restart")
            {
                var catalog = await RestartAsync().ConfigureAwait(false);
                _post(new { type = "extensions:result", extensionId = id, requestId, result = catalog });
                return;
            }

            Task startup;
            lock (_stateGate) startup = _startupTask;
            await startup.ConfigureAwait(false);

            HostSession? session;
            lock (_stateGate) session = _session;
            if (session is null || session.Closed)
                throw new InvalidOperationException("Extension host is not running. Restart extensions to recover.");

            session.PendingRequests[requestId] = id;
            session.Send(new
            {
                op = "handle",
                type,
                extensionId = id,
                requestId,
                method,
                args,
                enabled
            });
        }
        catch (Exception ex)
        {
            _log(id ?? "extensions-host", ex.ToString());
            _post(new { type = "extensions:result", extensionId = id, requestId, error = ex.Message });
        }
    }

    public async Task<JsonElement> RestartAsync(CancellationToken ct = default)
    {
        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_stopping) throw new InvalidOperationException("Extensions are stopping.");

            Task initialStartup;
            lock (_stateGate) initialStartup = _startupTask;
            try { await initialStartup.ConfigureAwait(false); }
            catch { }

            HostSession? oldSession;
            IReadOnlyList<string> previousHosts;
            lock (_stateGate)
            {
                oldSession = _session;
                _session = null;
                previousHosts = _mappings.Select(m => m.Host).ToList();
            }

            if (oldSession is not null)
                await StopSessionAsync(oldSession).ConfigureAwait(false);

            // The old host process has exited, so all extension DLL handles are released.
            ApplyPendingAndCleanup();

            IReadOnlyList<(string Host, string Directory)> nextMappings;
            lock (_stateGate)
            {
                _generation++;
                _mappings = nextMappings = ExtensionManager.ScanUiMappings(DirectoryPath, _generation);
            }
            _onUiMappingsChanged?.Invoke(previousHosts, nextMappings);

            var startTask = StartSessionAsync(ct);
            lock (_stateGate) _startupTask = startTask;
            await startTask.ConfigureAwait(false);

            HostSession? fresh;
            lock (_stateGate) fresh = _session;
            if (fresh is null) throw new InvalidOperationException("Extension host failed to start.");

            return await FetchCatalogAsync(fresh, ct).ConfigureAwait(false);
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    public async Task StopAsync()
    {
        _stopping = true;
        HostSession? session;
        Task startup;
        lock (_stateGate)
        {
            session = _session;
            _session = null;
            startup = _startupTask;
        }
        try { await startup.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); }
        catch { }
        lock (_stateGate)
        {
            session ??= _session;
            _session = null;
        }
        if (session is not null)
            await StopSessionAsync(session).ConfigureAwait(false);
    }

    private void ApplyPendingAndCleanup()
    {
        try { ExtensionUpdater.ApplyPending(DirectoryPath, message => _log("updates", message)); }
        catch (Exception ex) { _log("updates", ex.ToString()); }
        ExtensionUpdater.CleanupBackups(DirectoryPath);
    }

    private async Task StartSessionAsync(CancellationToken ct)
    {
        var pipeName = "TerminalV.ExtHost." + Guid.NewGuid().ToString("N");
        var pipe = CreatePipeServer(pipeName);
        var process = StartHostProcess(pipeName);
        var session = new HostSession(pipe, process);
        try
        {
            using var connectCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            connectCts.CancelAfter(TimeSpan.FromSeconds(15));
            await pipe.WaitForConnectionAsync(connectCts.Token).ConfigureAwait(false);

            session.ReaderTask = Task.Run(() => ReadLoopAsync(session));
            await session.Ready.Task.WaitAsync(TimeSpan.FromSeconds(15), ct).ConfigureAwait(false);
            lock (_stateGate) _session = session;
        }
        catch
        {
            session.ExpectedExit = true;
            await StopSessionAsync(session).ConfigureAwait(false);
            throw;
        }
    }

    private Process StartHostProcess(string pipeName)
    {
        var executable = Environment.ProcessPath
            ?? throw new InvalidOperationException("Missing process executable path.");
        var info = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        if (_hostEntryAssembly is not null
            && string.Equals(Path.GetFileNameWithoutExtension(executable), "dotnet", StringComparison.OrdinalIgnoreCase))
        {
            info.ArgumentList.Add(_hostEntryAssembly);
        }
        info.ArgumentList.Add("--extensions-host");
        info.ArgumentList.Add(DirectoryPath);
        info.ArgumentList.Add(_dataRoot);
        info.ArgumentList.Add(_generation.ToString());
        info.ArgumentList.Add(pipeName);
        if (!string.IsNullOrWhiteSpace(_updateBaseUrl))
            info.ArgumentList.Add(_updateBaseUrl);

        var process = Process.Start(info)
            ?? throw new InvalidOperationException("Could not start extension host process.");
        _ = DrainLogsAsync(process.StandardOutput, "stdout");
        _ = DrainLogsAsync(process.StandardError, "stderr");
        return process;
    }

    private async Task DrainLogsAsync(StreamReader reader, string streamName)
    {
        try
        {
            while (await reader.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line))
                    _log($"host:{streamName}", line);
            }
        }
        catch { }
    }

    private async Task ReadLoopAsync(HostSession session)
    {
        try
        {
            using var reader = new StreamReader(session.Pipe, Encoding.UTF8, false, 65536, leaveOpen: true);
            while (true)
            {
                var line = await reader.ReadLineAsync().ConfigureAwait(false);
                if (line is null) break;
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    var root = doc.RootElement;
                    var op = root.TryGetProperty("op", out var opProp) && opProp.ValueKind == JsonValueKind.String
                        ? opProp.GetString() : null;
                    switch (op)
                    {
                        case "ready":
                            session.Ready.TrySetResult(true);
                            break;
                        case "log":
                            var id = root.TryGetProperty("id", out var idP) ? idP.GetString() ?? "host" : "host";
                            var msg = root.TryGetProperty("message", out var msgP) ? msgP.GetString() ?? "" : "";
                            _log(id, msg);
                            break;
                        case "post":
                            if (root.TryGetProperty("payload", out var payload))
                                HandlePayload(session, payload.Clone());
                            break;
                    }
                }
                catch (Exception ex)
                {
                    _log("extensions-host", ex.Message);
                }
            }
        }
        catch (Exception ex)
        {
            if (!session.ExpectedExit) _log("extensions-host", ex.Message);
        }
        finally
        {
            session.Closed = true;
            session.Ready.TrySetException(new InvalidOperationException("Extension host exited before ready."));

            foreach (var (reqId, extId) in session.PendingRequests.ToArray())
            {
                if (session.PendingRequests.TryRemove(reqId, out _))
                    _post(new { type = "extensions:result", extensionId = extId, requestId = reqId,
                        error = "Extension host exited unexpectedly." });
            }
            foreach (var (reqId, tcs) in session.InternalRequests.ToArray())
            {
                if (session.InternalRequests.TryRemove(reqId, out _))
                    tcs.TrySetException(new InvalidOperationException("Extension host exited unexpectedly."));
            }

            if (!session.ExpectedExit && !_stopping)
            {
                lock (_stateGate)
                {
                    if (ReferenceEquals(_session, session)) _session = null;
                }
                _post(new { type = "extensions:host-crashed", error = "Extension host exited unexpectedly." });
            }
        }
    }

    private void HandlePayload(HostSession session, JsonElement payload)
    {
        if (payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty("type", out var typeProp) && typeProp.ValueKind == JsonValueKind.String
            && typeProp.GetString() == "extensions:result"
            && payload.TryGetProperty("requestId", out var reqProp) && reqProp.ValueKind == JsonValueKind.String
            && reqProp.GetString() is { } reqId)
        {
            if (session.InternalRequests.TryRemove(reqId, out var tcs))
            {
                if (payload.TryGetProperty("error", out var errProp) && errProp.ValueKind == JsonValueKind.String)
                    tcs.TrySetException(new InvalidOperationException(errProp.GetString()));
                else if (payload.TryGetProperty("result", out var resProp))
                    tcs.TrySetResult(resProp.Clone());
                else
                    tcs.TrySetResult(default);
                return;
            }
            session.PendingRequests.TryRemove(reqId, out _);
        }
        _post(payload);
    }

    private static async Task<JsonElement> FetchCatalogAsync(HostSession session, CancellationToken ct)
    {
        var reqId = "__catalog_" + Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        session.InternalRequests[reqId] = tcs;
        session.Send(new { op = "handle", type = "extensions:list", requestId = reqId, enabled = false });
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(15));
        await using var reg = deadline.Token.Register(() =>
        {
            if (session.InternalRequests.TryRemove(reqId, out _))
                tcs.TrySetCanceled(deadline.Token);
        });
        return await tcs.Task.ConfigureAwait(false);
    }

    private static async Task StopSessionAsync(HostSession session)
    {
        session.ExpectedExit = true;
        session.Closed = true;
        try { session.Send(new { op = "shutdown" }); }
        catch { }
        try { session.Process.StandardInput.Close(); }
        catch { }
        try
        {
            await session.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(4)).ConfigureAwait(false);
        }
        catch
        {
            try { session.Process.Kill(entireProcessTree: true); } catch { }
            try { session.Process.WaitForExit(2000); } catch { }
        }
        if (session.ReaderTask is { } readerTask)
        {
            try { await readerTask.WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false); }
            catch { }
        }
        session.Dispose();
    }

    private static NamedPipeServerStream CreatePipeServer(string pipeName)
    {
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            if (identity.User is { } sid)
            {
                var security = new PipeSecurity();
                security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
                return NamedPipeServerStreamAcl.Create(
                    pipeName,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous,
                    inBufferSize: 65536,
                    outBufferSize: 65536,
                    security);
            }
        }
        catch { }

        return new NamedPipeServerStream(
            pipeName,
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            inBufferSize: 65536,
            outBufferSize: 65536);
    }

    private sealed class HostSession : IDisposable
    {
        private readonly object _writeGate = new();
        private StreamWriter? _writer;

        public NamedPipeServerStream Pipe { get; }
        public Process Process { get; }
        public TaskCompletionSource<bool> Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task? ReaderTask { get; set; }
        public ConcurrentDictionary<string, string?> PendingRequests { get; } = new(StringComparer.Ordinal);
        public ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> InternalRequests { get; } = new(StringComparer.Ordinal);
        public volatile bool ExpectedExit;
        public volatile bool Closed;

        public HostSession(NamedPipeServerStream pipe, Process process)
        {
            Pipe = pipe;
            Process = process;
        }

        public void Send(object message)
        {
            if (Closed || !Pipe.IsConnected) throw new InvalidOperationException("Extension host session is closed.");
            var line = JsonSerializer.Serialize(message, ExtensionManifest.Json);
            lock (_writeGate)
            {
                _writer ??= new StreamWriter(Pipe, new UTF8Encoding(false), 65536, leaveOpen: true);
                _writer.WriteLine(line);
                _writer.Flush();
            }
        }

        public void Dispose()
        {
            try { _writer?.Dispose(); } catch { }
            try { Pipe.Dispose(); } catch { }
            try { Process.Dispose(); } catch { }
        }
    }
}
