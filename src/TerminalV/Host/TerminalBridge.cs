using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Media;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Extensions.Localization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using SelfUpdateKit;
using TerminalV.Data;
using TerminalV.Diagnostics;
using TerminalV.Extensions;
using TerminalV.Gateway;
using TerminalV.Localization;
using TerminalV.Pty;
using TerminalV.Shell;
using TerminalV.Ssh;
using TerminalV.Update;

namespace TerminalV.Host;

internal sealed class TerminalBridge : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = CreateJsonOptions();

    private static JsonSerializerOptions CreateJsonOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true
        };
        JsonDefaults.AddNullToDefault(options);
        return options;
    }

    private readonly Dispatcher _dispatcher;
    private readonly CoreWebView2 _webView;
    private readonly IStringLocalizer _localizer;
    private readonly ConcurrentDictionary<string, ConPtySession> _sessions = new();
    private readonly ShellInfo _shell;
    private readonly int _buildNumber;
    private readonly bool _canUpdate;
    private readonly CancellationTokenSource _updateCts = new();
    private readonly AppDatabase _db = new();
    private readonly SessionClient _host = new();
    private readonly MirrorClientService _mirror;
    private readonly Dictionary<string, Queue<string>> _attachBacklog = new();
    private GatewaySessionInfo[] _gatewaySessions = [];
    private readonly ExtensionHostController? _extensions;
    private readonly ExtensionUiRouter _uiRouter = new();
    private readonly string? _extensionsError;
    private int _updateBusy;
    private int _catalogBusy;
    private int _shortcutsBusy;
    private int _backgroundBusy;
    private readonly ShortcutService _shortcuts = new(Environment.ProcessPath);
    private readonly Stopwatch _bellClock = Stopwatch.StartNew();
    private long _lastBellMs = -2000;
    private bool _disposed;
    private bool _readyReceived;
    private readonly Func<object>? _gatewayStatus;
    private string? _flushRequestId;
    private TaskCompletionSource<bool>? _flushCompletion;

    public event Action? SettingsChanged;
    public event Action? RestartRequested;
    internal SessionClientBackend GatewayBackend { get; }

    public TerminalBridge(Dispatcher dispatcher, CoreWebView2 webView, Func<object>? gatewayStatus = null, IStringLocalizerFactory? localizerFactory = null)
    {
        _dispatcher = dispatcher;
        _webView = webView;
        _gatewayStatus = gatewayStatus;
        _localizer = localizerFactory?.Create(typeof(TerminalBridge)) ?? LocalizationService.Localizer;
        _shell = ShellResolver.Resolve();
        _buildNumber = Environment.OSVersion.Version.Build;
        _canUpdate = AppVersion.CanSelfUpdate(Environment.ProcessPath);
        GatewayBackend = new SessionClientBackend(_host);
        GatewayBackend.DesktopData += (id, data, replay) => Post(new { type = "data", id, data, replay });
        GatewayBackend.GeometryChanged += (id, cols, rows) =>
            Post(new { type = "pty-geometry", id, cols, rows, remote = GatewayBackend.IsPhoneOwned(id) });
        GatewayBackend.Created += (id, cwd, shell, startupCommand, wslDistribution) =>
            Post(new { type = "remote-session-created", id, cwd, shell, startupCommand, wslDistribution });
        UpdateGatewaySessions(_db.LoadSessions());
        _host.Exited += (id, code) => Post(new { type = "exit", id, code });
        _host.DirectoryChanged += (id, cwd, notice) => Post(new { type = "cwd", id, cwd, notice });
        _host.Error += (id, message) => Post(new { type = "error", id, message });
        _mirror = new MirrorClientService(Post, (id, message) => Diag.Log("mirror", id, message));
        _webView.AddWebResourceRequestedFilter("https://*" + ExtensionUiRouter.HostSuffix + "/*", CoreWebView2WebResourceContext.All);
        _webView.WebResourceRequested += OnExtensionResourceRequested;
        try
        {
            _extensions = new ExtensionHostController(
                Path.Combine(AppPaths.Root, "extensions"),
                Path.Combine(AppPaths.Root, "extension-data"),
                Post,
                (id, message) => Diag.Log("extensions", id, message),
                UpdateExtensionMappings);
            _uiRouter.UpdateMappings(_extensions.UiMappings);
        }
        catch (Exception ex)
        {
            _extensionsError = ex.Message;
            if (_extensions is not null) _ = _extensions.StopAsync();
            Diag.Log("extensions", "Extension manager initialization failed", ex.ToString());
        }
    }

    public void SendInitIfNotReady()
    {
        if (!_readyReceived) SendInit();
    }

    public void SendInit()
    {
        Post(new
        {
            type = "init",
            shellName = _shell.DisplayName,
            buildNumber = _buildNumber,
            version = AppVersion.Informational,
            updateSupported = _canUpdate,
            shortcutsSupported = _shortcuts.Supported,
            extensionsSupported = _extensions is not null && _extensionsError is null,
            extensionsError = _extensionsError,
            settings = _db.LoadSettings(),
            sessions = _db.LoadSessions(),
            layouts = _db.LoadLayouts(),
            profiles = _db.LoadProfiles(),
            liveIds = LiveIds(),
            cwdTrackingSupported = _host.CwdTrackingSupported,
            launchProfilesSupported = _host.LaunchProfilesSupported,
            environmentRefreshSupported = _host.EnvironmentRefreshSupported,
            fonts = SystemFonts(),
            gateway = _gatewayStatus?.Invoke()
        });

        if (_canUpdate)
        {
            _ = CheckUpdatesAsync(silent: true);
        }
    }

    internal GatewaySessionInfo[] GatewaySessions() => Volatile.Read(ref _gatewaySessions);

    private void UpdateGatewaySessions(IEnumerable<SessionRecord> sessions) =>
        Volatile.Write(ref _gatewaySessions, sessions.Select(s => new GatewaySessionInfo
        {
            Id = s.Id, Title = s.Title, CustomTitle = s.CustomTitle,
            Hidden = s.Hidden, SortOrder = s.SortOrder, Active = s.Active
        }).ToArray());

    private async Task AttachDesktopAsync(string id, int cols, int rows)
    {
        Exception? failure = null;
        try { await GatewayBackend.AttachDesktopAsync(id, cols, rows).ConfigureAwait(false); }
        catch (Exception ex) { failure = ex; }
        await _dispatcher.InvokeAsync(() =>
        {
            if (!_attachBacklog.Remove(id, out var waiting) || _disposed) return;
            if (failure is not null)
            {
                Diag.Log("bridge", $"attach failed id={id}: {failure.Message}", null);
                var isTimeout = failure is TimeoutException;
                Post(new
                {
                    type = "error",
                    id,
                    message = failure.Message,
                    code = isTimeout ? "attach-timeout" : null,
                    retryAttach = isTimeout
                });
            }
            else
                while (waiting.TryDequeue(out var message)) Handle(message);
        });
    }

    public async Task FlushAsync()
    {
        if (_disposed) throw new ObjectDisposedException(nameof(TerminalBridge));
        if (_flushCompletion is not null) throw new InvalidOperationException(_localizer["Error_SaveAlreadyInProgress"]);

        var requestId = Guid.NewGuid().ToString("N");
        var completion = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _flushRequestId = requestId;
        _flushCompletion = completion;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            var result = await _webView.ExecuteScriptAsync(
                $"typeof window.terminalvFlush === 'function' ? (window.terminalvFlush({JsonSerializer.Serialize(requestId)}), true) : false")
                .WaitAsync(timeout.Token);
            if (result == "false") return;
            await completion.Task.WaitAsync(timeout.Token);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            throw new TimeoutException(_localizer["Error_FlushTimeout"]);
        }
        finally
        {
            _flushRequestId = null;
            _flushCompletion = null;
        }
    }

    public void Handle(string json)
    {
        IncomingMessage? message;
        try
        {
            message = JsonSerializer.Deserialize<IncomingMessage>(json, JsonOptions);
        }
        catch (JsonException)
        {
            return;
        }

        if (message?.Type is null)
        {
            return;
        }

        if ((message.Type is "resize" or "write") && message.Id is { } pendingId &&
            _attachBacklog.TryGetValue(pendingId, out var waiting))
        {
            waiting.Enqueue(json);
            return;
        }

        if (message.Type.StartsWith("extensions:", StringComparison.Ordinal))
        {
            if (_extensions is not null && _extensionsError is null)
                _ = Task.Run(() => _extensions.HandleAsync(message.Type, message.ExtensionId, message.RequestId,
                    message.Method, message.Args, message.Enabled));
            else
                Post(new { type = "extensions:result", requestId = message.RequestId, extensionId = message.ExtensionId,
                    error = _extensionsError ?? "Extensions are unavailable." });
            return;
        }

        switch (message.Type)
        {
            case "create":
                Create(message, restart: false);
                break;
            case "restart":
                Create(message, restart: true);
                break;
            case "attach":
                if (message.Id is { } attachingId)
                {
                    if (MirrorClientService.IsMirrorId(attachingId))
                    {
                        _ = _mirror.AttachAsync(attachingId, message.Cols ?? 80, message.Rows ?? 24);
                        break;
                    }
                    if (!_attachBacklog.ContainsKey(attachingId))
                    {
                        _attachBacklog[attachingId] = new Queue<string>();
                        _ = AttachDesktopAsync(attachingId, message.Cols ?? 80, message.Rows ?? 24);
                    }
                }
                break;
            case "write":
                if (message.Id is not null && message.Data is not null)
                {
                    if (MirrorClientService.IsMirrorId(message.Id))
                    {
                        _mirror.Write(message.Id, message.Data);
                        break;
                    }
                    var isPaste = message.Data.Contains("\u001b[200~");
                    var swBridge = Stopwatch.StartNew();
                    if (isPaste || message.Data.Length > 4000)
                    {
                        var writeId = message.Id;
                        var writeData = message.Data;
                        Diag.Log("bridge", $"write async id={writeId} len={writeData.Length} isPaste={isPaste}", null);
                        _ = Task.Run(() =>
                        {
                            var sw = Stopwatch.StartNew();
                            try
                            {
                                if (_host.Ensure())
                                {
                                    GatewayBackend.ReclaimDesktopGeometry(writeId);
                                    _host.Write(writeId, writeData);
                                }
                                else if (_sessions.TryGetValue(writeId, out var writing))
                                    writing.Write(writeData);
                            }
                            finally
                            {
                                sw.Stop();
                                if (sw.ElapsedMilliseconds > 30)
                                    Diag.Log("bridge", $"write async done id={writeId} ms={sw.ElapsedMilliseconds}", null);
                            }
                        });
                    }
                    else
                    {
                        Diag.Log("bridge", $"write sync id={message.Id} len={message.Data.Length}", null);
                        var sw = Stopwatch.StartNew();
                        if (_host.Ensure())
                        {
                            GatewayBackend.ReclaimDesktopGeometry(message.Id);
                            _host.Write(message.Id, message.Data);
                        }
                        else if (_sessions.TryGetValue(message.Id, out var writing))
                            writing.Write(message.Data);
                        sw.Stop();
                        if (sw.ElapsedMilliseconds > 30)
                            Diag.Log("bridge", $"write sync done id={message.Id} ms={sw.ElapsedMilliseconds}", null);
                    }
                    swBridge.Stop();
                }
                break;
            case "resize":
                if (message.Id is not null)
                {
                    var cols = message.Cols ?? 80;
                    var rows = message.Rows ?? 24;
                    if (MirrorClientService.IsMirrorId(message.Id))
                    {
                        _mirror.Resize(message.Id, cols, rows);
                        break;
                    }
                    if (_host.Ensure())
                    {
                        GatewayBackend.ResizeDesktop(message.Id, cols, rows);
                    }
                    else if (_sessions.TryGetValue(message.Id, out var resizing))
                    {
                        resizing.Resize(cols, rows);
                    }
                }
                break;
            case "kill":
                if (message.Id is not null)
                {
                    Kill(message.Id);
                }
                break;
            case "clipboard-read":
                PostClipboard(message.RequestId);
                break;
            case "paste-file-store":
                StorePasteFile(message.RequestId, message.Id, message.Data);
                break;
            case "clipboard-image-store":
                StoreClipboardImage(message.RequestId, message.Id);
                break;
            case "clipboard-write":
                if (!string.IsNullOrEmpty(message.Data))
                {
                    _dispatcher.BeginInvoke(() =>
                    {
                        try
                        {
                            Clipboard.SetText(message.Data);
                        }
                        catch
                        {
                        }
                    });
                }
                break;
            case "bell":
                var now = _bellClock.ElapsedMilliseconds;
                if (now - _lastBellMs >= 2000)
                {
                    _lastBellMs = now;
                    SystemSounds.Beep.Play();
                }
                break;
            case "open-author":
                _dispatcher.BeginInvoke(() =>
                {
                    const string authorUrl = "https://github.com/XYphrodite";
                    try
                    {
                        using var browser = Process.Start(new ProcessStartInfo(authorUrl) { UseShellExecute = true });
                    }
                    catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
                    {
                        MessageBox.Show(_localizer["Error_OpenBrowserAuthor"] + authorUrl,
                            _localizer["Window_Title"], MessageBoxButton.OK, MessageBoxImage.Warning);
                    }
                });
                break;
            case "open-link":
                _dispatcher.BeginInvoke(() =>
                {
                    var uri = message.Uri;
                    if (string.IsNullOrWhiteSpace(uri))
                    {
                        return;
                    }

                    uri = uri.Trim();
                    if (!Uri.TryCreate(uri, UriKind.Absolute, out var parsed)
                        || (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps))
                    {
                        return;
                    }

                    try
                    {
                        using var browser = Process.Start(new ProcessStartInfo(parsed.AbsoluteUri) { UseShellExecute = true });
                    }
                    catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
                    {
                        MessageBox.Show(_localizer["Error_OpenBrowserLink"] + parsed.AbsoluteUri,
                            _localizer["Window_Title"], MessageBoxButton.OK, MessageBoxImage.Warning);
                    }
                });
                break;
            case "update-check":
                _ = CheckUpdatesAsync(silent: false);
                break;
            case "update-apply":
                _ = ApplyUpdateAsync();
                break;
            case "persist-settings":
                PersistSettings(message.Data, message.RequestId);
                break;
            case "persist-sessions":
                PersistSessions(message);
                break;
            case "flush-skipped":
                CompleteFlush(message.RequestId);
                break;
            case "persist-profiles":
                try
                {
                    _db.SaveProfiles(message.Profiles ?? throw new ArgumentException(_localizer["Error_NoProfiles"]));
                    Post(new { type = "profiles-saved", requestId = message.RequestId, profiles = _db.LoadProfiles() });
                }
                catch (Exception ex) when (ex is ArgumentException or Microsoft.Data.Sqlite.SqliteException)
                {
                    Post(new { type = "profiles-saved", requestId = message.RequestId, error = ex.Message });
                }
                break;
            case "list-launch-targets":
                _ = SendLaunchTargetsAsync(message.RequestId);
                break;
            case "create-shortcuts":
                _ = CreateShortcutsAsync(message);
                break;
            case "ready":
                _readyReceived = true;
                SendInit();
                break;
            case "diag":
                if (message.Data is not null)
                    Diag.Log("ui", message.Data, message.Id);
                break;
            case "pick-background":
                PickBackground();
                break;
            case "mirror-discover":
                _ = Task.Run(async () =>
                {
                    var result = await TailnetPeerDiscovery.DiscoverAsync().ConfigureAwait(false);
                    Post(new
                    {
                        type = "mirror-peers",
                        available = result.Available,
                        state = result.State,
                        peers = result.Peers,
                        error = result.Error
                    });
                });
                break;
            case "mirror-connect":
                _ = RunMirrorAsync(() => _mirror.ConnectAsync(message.Url ?? message.Uri, message.Token, message.Tailnet));
                break;
            case "mirror-refresh":
                _ = RunMirrorAsync(() => _mirror.RefreshAsync());
                break;
            case "mirror-disconnect":
                _ = RunMirrorAsync(() => _mirror.DisconnectAsync());
                break;
            case "mirror-create":
                _ = RunMirrorAsync(() => _mirror.CreateRemoteSessionAsync(message.Cols ?? 80, message.Rows ?? 24));
                break;
        }
    }

    private async Task RunMirrorAsync(Func<Task> action)
    {
        try { await action().ConfigureAwait(false); }
        catch (Exception ex)
        {
            Diag.Log("mirror", "command failed", ex.Message);
            Post(new { type = "mirror-state", status = "error", error = ex.Message, sessions = _mirror.Catalog });
        }
    }

    public Task StopExtensionsAsync() => _extensions?.StopAsync() ?? Task.CompletedTask;

    private void UpdateExtensionMappings(
        IReadOnlyList<string> previousHosts,
        IReadOnlyList<(string Host, string Directory)> nextMappings)
    {
        if (_disposed) return;
        _uiRouter.UpdateMappings(nextMappings);
    }

    private void OnExtensionResourceRequested(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var uri = e.Request.Uri;
        if (!ExtensionUiRouter.IsExtensionRequest(uri))
            return;

        const string corsHeaders =
            "Access-Control-Allow-Origin: *\r\n" +
            "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n" +
            "Access-Control-Allow-Headers: *\r\n" +
            "Cache-Control: no-store";

        if (string.Equals(e.Request.Method, "OPTIONS", StringComparison.OrdinalIgnoreCase))
        {
            e.Response = _webView.Environment.CreateWebResourceResponse(null, 204, "No Content", corsHeaders);
            return;
        }

        if (!string.Equals(e.Request.Method, "GET", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(e.Request.Method, "HEAD", StringComparison.OrdinalIgnoreCase))
        {
            e.Response = _webView.Environment.CreateWebResourceResponse(null, 405, "Method Not Allowed", corsHeaders);
            return;
        }

        if (!_uiRouter.TryResolveFile(uri, out var filePath, out var contentType))
        {
            e.Response = _webView.Environment.CreateWebResourceResponse(null, 404, "Not Found", corsHeaders);
            return;
        }

        try
        {
            Stream? content = string.Equals(e.Request.Method, "HEAD", StringComparison.OrdinalIgnoreCase)
                ? null
                : new MemoryStream(File.ReadAllBytes(filePath), writable: false);
            e.Response = _webView.Environment.CreateWebResourceResponse(
                content,
                200,
                "OK",
                $"Content-Type: {contentType}\r\n{corsHeaders}");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Diag.Log("extensions", "Extension UI asset read failed", ex.Message);
            e.Response = _webView.Environment.CreateWebResourceResponse(null, 404, "Not Found", corsHeaders);
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        try { _webView.WebResourceRequested -= OnExtensionResourceRequested; } catch { }
        _ = StopExtensionsAsync();
        _updateCts.Cancel();
        _updateCts.Dispose();
        _db.Dispose();
        GatewayBackend.Dispose();
        _mirror.Dispose();
        _attachBacklog.Clear();
        _host.Dispose();
        foreach (var id in _sessions.Keys)
        {
            if (_sessions.TryRemove(id, out var session))
            {
                session.Dispose();
            }
        }
    }

    private async Task CreateShortcutsAsync(IncomingMessage message)
    {
        if (Interlocked.Exchange(ref _shortcutsBusy, 1) == 1)
        {
            Post(new { type = "shortcuts-created", requestId = message.RequestId, error = _localizer["Error_ShortcutsBusy"] });
            return;
        }
        try
        {
            var results = await _shortcuts.CreateAsync(message.StartMenu, message.Desktop).ConfigureAwait(false);
            Post(new { type = "shortcuts-created", requestId = message.RequestId, results });
        }
        catch (Exception error)
        {
            Post(new { type = "shortcuts-created", requestId = message.RequestId, error = error.Message });
        }
        finally { Interlocked.Exchange(ref _shortcutsBusy, 0); }
    }

    private async Task CheckUpdatesAsync(bool silent)
    {
        if (!_canUpdate)
        {
            if (!silent)
            {
                Post(new
                {
                    type = "update",
                    status = "unsupported",
                    message = _localizer["Error_UpdateUnsupported"]
                });
            }

            return;
        }

        try
        {
            var options = TerminalVUpdate.Options(TerminalVUpdate.InstalledVariant(Environment.ProcessPath));
            using var source = new GitHubReleaseSource(options);
            var service = new SelfUpdateService(Environment.ProcessPath!, AppVersion.Current, source, options);
            var report = await service.CheckAsync(_updateCts.Token).ConfigureAwait(false);
            if (report.Status == SelfUpdateStatus.AlreadyCurrent)
            {
                if (!silent)
                {
                    PostUpdate("current", report);
                }

                return;
            }

            PostUpdate("available", report);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex) when (silent)
        {
            Debug.WriteLine(ex);
        }
        catch (Exception ex)
        {
            Post(new { type = "update", status = "error", message = ex.Message });
        }
    }

    private async Task ApplyUpdateAsync()
    {
        if (!_canUpdate)
        {
            Post(new
            {
                type = "update",
                status = "unsupported",
                message = _localizer["Error_UpdateUnsupported"]
            });
            return;
        }

        if (Interlocked.Exchange(ref _updateBusy, 1) == 1)
        {
            return;
        }

        Post(new { type = "update", status = "downloading", current = AppVersion.Informational });
        try
        {
            var options = TerminalVUpdate.Options(TerminalVUpdate.InstalledVariant(Environment.ProcessPath));
            using var source = new GitHubReleaseSource(options);
            var service = new SelfUpdateService(Environment.ProcessPath!, AppVersion.Current, source, options);
            var lastProgress = Stopwatch.StartNew();
            var report = await service.UpdateAsync(new SelfUpdateRequest(), _updateCts.Token, progress =>
            {
                if (progress.Phase == SelfUpdatePhase.Downloading)
                {
                    // Throttle to the same cadence the CLI paints at: the WebView
                    // cannot render faster than the screen anyway.
                    if (lastProgress.ElapsedMilliseconds < 150) return;
                    lastProgress.Restart();
                    Post(new
                    {
                        type = "update",
                        status = "downloading",
                        current = AppVersion.Informational,
                        received = progress.ReceivedBytes,
                        total = progress.TotalBytes
                    });
                    return;
                }
                if (progress.Phase == SelfUpdatePhase.Verifying)
                {
                    Post(new { type = "update", status = "verifying", current = AppVersion.Informational });
                    return;
                }
                if (progress.Phase == SelfUpdatePhase.Installing)
                {
                    Post(new { type = "update", status = "installing", current = AppVersion.Informational });
                }
            }).ConfigureAwait(false);
            if (report.Status == SelfUpdateStatus.AlreadyCurrent)
            {
                PostUpdate("current", report);
                return;
            }

            PostUpdate("restarting", report);
            Restart();
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            Post(new { type = "update", status = "error", message = ex.Message });
        }
        finally
        {
            Interlocked.Exchange(ref _updateBusy, 0);
        }
    }

    private void Restart()
    {
        _dispatcher.BeginInvoke(() => { if (!_disposed) RestartRequested?.Invoke(); });
    }

    private void PostUpdate(string status, SelfUpdateReport report) =>
        Post(new
        {
            type = "update",
            status,
            current = report.Installed.ToString(),
            latest = report.Release.ToString(),
            tag = report.Tag
        });

    private string[] LiveIds()
    {
        try
        {
            return _host.Ensure() ? _host.List() : [];
        }
        catch
        {
            return [];
        }
    }

    private void Create(IncomingMessage message, bool restart = false)
    {
        if (string.IsNullOrWhiteSpace(message.Id))
        {
            return;
        }

        if (restart)
        {
            _attachBacklog.Remove(message.Id);
        }

        try
        {
            var isWsl = message.Shell == "wsl";
            if (isWsl && message.Cwd is not null)
                throw new ArgumentException(_localizer["Error_WslQuickStart"]);
            var cwd = WorkingDirectory.Resolve(isWsl ? null : message.Cwd);
            if (message.Shell is not null && cwd.Notice is not null && (!restart || !string.IsNullOrWhiteSpace(message.StartupCommand)))
                throw new DirectoryNotFoundException(_localizer["Error_ProfileFolderNotFound"] + message.Cwd);
            if (!isWsl) Post(new { type = "cwd", id = message.Id, cwd = cwd.Path, notice = cwd.Notice });
            if (_host.Ensure())
            {
                var cols = message.Cols ?? 80;
                var rows = message.Rows ?? 24;
                GatewayBackend.SessionCreated(message.Id, desktopAttached: true, cols: cols, rows: rows);
                if (restart)
                    _host.Restart(message.Id, Math.Max(cols, 1), Math.Max(rows, 1),
                        isWsl || message.Cwd is null ? null : cwd.Path, message.Shell, message.StartupCommand, message.WslDistribution);
                else
                    _host.Create(message.Id, Math.Max(cols, 1), Math.Max(rows, 1),
                        isWsl || message.Cwd is null ? null : cwd.Path, message.Shell, message.StartupCommand, message.WslDistribution);
                return;
            }

            if (!restart && message.Shell is not null && _sessions.ContainsKey(message.Id))
                throw new InvalidOperationException(_localizer["Error_SessionAlreadyRunning"]);
            var shell = ShellResolver.Resolve(isWsl || (message.Cwd is null && message.Shell is null) ? null : cwd.Path, message.Shell,
                message.Shell is null ? null : message.StartupCommand, message.WslDistribution);
            KillLocal(message.Id);
            ConPtySession.Start(
                message.Id,
                shell.CommandLine,
                cwd.Path,
                Math.Max(message.Cols ?? 80, 1),
                Math.Max(message.Rows ?? 24, 1), session =>
                {
                    _sessions[session.Id] = session;
                    session.Output += data =>
                    {
                        if (_sessions.TryGetValue(session.Id, out var current) && ReferenceEquals(current, session))
                            Post(new { type = "data", id = session.Id, data });
                    };
                    session.DirectoryChanged += path =>
                    {
                        if (!isWsl && _sessions.TryGetValue(session.Id, out var current) && ReferenceEquals(current, session))
                            Post(new { type = "cwd", id = session.Id, cwd = path });
                    };
                    session.Exited += code =>
                    {
                        if (((ICollection<KeyValuePair<string, ConPtySession>>)_sessions).Remove(new KeyValuePair<string, ConPtySession>(session.Id, session)))
                        {
                            Post(new { type = "exit", id = session.Id, code });
                            session.Dispose();
                        }
                    };
                });
        }
        catch (Exception ex)
        {
            Post(new { type = "error", id = message.Id, message = ex.Message });
        }
    }

    private async Task SendLaunchTargetsAsync(string? requestId)
    {
        if (Interlocked.Exchange(ref _catalogBusy, 1) == 1)
        {
            Post(new { type = "launch-targets", requestId, error = _localizer["Error_LaunchTargetsBusy"] });
            return;
        }
        try
        {
            var catalog = await LaunchCatalog.DiscoverAsync(_updateCts.Token).ConfigureAwait(false);
            Post(new { type = "launch-targets", requestId, targets = catalog.Targets, notice = catalog.Notice });
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { Post(new { type = "launch-targets", requestId, error = ex.Message }); }
        finally { Interlocked.Exchange(ref _catalogBusy, 0); }
    }

    private void Kill(string id)
    {
        if (MirrorClientService.IsMirrorId(id))
        {
            _mirror.Detach(id);
            return;
        }
        if (_host.Ensure())
        {
            _host.Kill(id);
        }

        KillLocal(id);
    }

    private void KillLocal(string id)
    {
        if (_sessions.TryRemove(id, out var session))
        {
            session.Dispose();
        }
    }

    private void PersistSettings(string? json, string? requestId)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return;
        }

        try
        {
            var settings = JsonSerializer.Deserialize<AppSettings>(json, JsonOptions);
            if (settings is not null)
            {
                if (string.IsNullOrEmpty(settings.GatewayToken))
                {
                    try
                    {
                        var stored = _db.LoadSettings();
                        if (!string.IsNullOrEmpty(stored.GatewayToken))
                        {
                            settings.GatewayToken = stored.GatewayToken;
                        }
                    }
                    catch
                    {
                    }
                }

                if (settings.GatewayPort is < 1 or > 65535)
                {
                    settings.GatewayPort = 5454;
                }

                _db.SaveSettings(settings);
                SettingsChanged?.Invoke();
            }
        }
        catch (Exception ex) when (ex is JsonException or Microsoft.Data.Sqlite.SqliteException)
        {
            Diag.Log("persistence", "Settings save failed", ex.ToString());
            CompleteFlush(requestId, ex);
        }
    }

    private void PersistSessions(IncomingMessage message)
    {
        try
        {
            List<SessionRecord>? sessions = message.Sessions;
            if (sessions is null && !string.IsNullOrWhiteSpace(message.Data))
            {
                sessions = JsonSerializer.Deserialize<List<SessionRecord>>(message.Data, JsonOptions);
            }

            if (sessions is null)
            {
                CompleteFlush(message.RequestId, new InvalidOperationException(_localizer["Error_NoProfiles"]));
                return;
            }

            _db.SaveSessions(sessions, message.Layouts);
            UpdateGatewaySessions(sessions);
            CompleteFlush(message.RequestId);
        }
        catch (Exception ex) when (ex is JsonException or Microsoft.Data.Sqlite.SqliteException or ArgumentException or InvalidOperationException)
        {
            Diag.Log("persistence", "Session save failed", ex.ToString());
            CompleteFlush(message.RequestId, ex);
        }
    }

    private void CompleteFlush(string? requestId, Exception? error = null)
    {
        if (requestId is null || requestId != _flushRequestId) return;
        if (error is null) _flushCompletion?.TrySetResult(true);
        else _flushCompletion?.TrySetException(error);
    }

    private void PickBackground()
    {
        if (Interlocked.Exchange(ref _backgroundBusy, 1) == 1)
        {
            return;
        }

        _ = Task.Run(async () =>
        {
            var tempFile = Path.Combine(Path.GetTempPath(), $"terminalv-bg-{Guid.NewGuid():N}.txt");
            try
            {
                string? selectedPath = null;
                var exe = Environment.ProcessPath;
                if (!string.IsNullOrWhiteSpace(exe) && File.Exists(exe))
                {
                    var psi = new ProcessStartInfo(exe)
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true
                    };
                    psi.ArgumentList.Add("--pick-background");
                    psi.ArgumentList.Add(tempFile);
                    try { AllowSetForegroundWindow(-1); } catch { }
                    using var proc = Process.Start(psi);
                    if (proc is not null)
                    {
                        try { AllowSetForegroundWindow(proc.Id); } catch { }
                        await proc.WaitForExitAsync(_updateCts.Token).ConfigureAwait(false);
                        if (File.Exists(tempFile))
                        {
                            var content = (await File.ReadAllTextAsync(tempFile, _updateCts.Token).ConfigureAwait(false)).Trim();
                            if (!string.IsNullOrWhiteSpace(content) && File.Exists(content))
                            {
                                selectedPath = content;
                            }
                        }
                    }
                }
                else
                {
                    await _dispatcher.InvokeAsync(() =>
                    {
                        var dialog = new OpenFileDialog
                        {
                            Title = _localizer["Dialog_BackgroundTitle"],
                            Filter = _localizer["Dialog_ImageFilter"],
                            CheckFileExists = true,
                            DereferenceLinks = true,
                            Multiselect = false
                        };
                        var owner = Application.Current?.MainWindow;
                        if ((owner is { IsLoaded: true } ? dialog.ShowDialog(owner) : dialog.ShowDialog()) == true)
                        {
                            selectedPath = dialog.FileName;
                        }
                    }, DispatcherPriority.Background);
                }

                if (string.IsNullOrWhiteSpace(selectedPath) || _disposed)
                {
                    return;
                }

                await _dispatcher.InvokeAsync(() =>
                {
                    if (_disposed) return;
                    try
                    {
                        var url = _db.ImportBackground(selectedPath);
                        Post(new { type = "background-picked", path = url });
                    }
                    catch (Exception ex)
                    {
                        Diag.Log("bridge", "PickBackground import failed", ex.ToString());
                        Post(new { type = "update", status = "error", message = ex.Message });
                    }
                });
            }
            catch (OperationCanceledException)
            {
            }
            catch (Exception ex)
            {
                Diag.Log("bridge", "PickBackground failed", ex.ToString());
                Post(new { type = "update", status = "error", message = ex.Message });
            }
            finally
            {
                try { if (File.Exists(tempFile)) File.Delete(tempFile); } catch { }
                Interlocked.Exchange(ref _backgroundBusy, 0);
            }
        });
    }

    private static List<string> SystemFonts()
    {
        try
        {
            return Fonts.SystemFontFamilies
                .Select(font => font.Source)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(name => name, StringComparer.OrdinalIgnoreCase)
                .ToList();
        }
        catch
        {
            return
            [
                "Cascadia Code",
                "Cascadia Mono",
                "Consolas",
                "Courier New",
                "Segoe UI"
            ];
        }
    }

    private void PostClipboard(string? requestId)
    {
        _dispatcher.BeginInvoke(() =>
        {
            string data;
            try
            {
                data = Clipboard.ContainsText() ? Clipboard.GetText() : "";
            }
            catch
            {
                data = "";
            }

            Post(new { type = "clipboard-data", requestId, data });
        });
    }

    private void StorePasteFile(string? requestId, string? id, string? data)
    {
        if (string.IsNullOrEmpty(data))
        {
            Post(new { type = "paste-file-stored", requestId, error = "empty clipboard" });
            return;
        }

        _ = Task.Run(async () =>
        {
            try
            {
                string path;
                if (MirrorClientService.IsMirrorId(id))
                {
                    using var ms = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(data), writable: false);
                    path = await _mirror.UploadStreamAsync(ms, $"paste-{Guid.NewGuid():N}.txt").ConfigureAwait(false);
                }
                else
                {
                    path = PasteFileStore.Save(data);
                }
                Diag.Log("bridge", $"paste-file stored len={data.Length} path={path}", null);
                Post(new { type = "paste-file-stored", requestId, path });
            }
            catch (Exception ex)
            {
                Diag.Log("bridge", $"paste-file store failed: {ex.Message}", null);
                Post(new { type = "paste-file-stored", requestId, error = ex.Message });
            }
        });
    }

    // An image-only clipboard becomes a temp PNG; the UI pastes its path.
    private void StoreClipboardImage(string? requestId, string? id)
    {
        _dispatcher.BeginInvoke(() =>
        {
            BitmapSource? image = null;
            try
            {
                image = Clipboard.ContainsImage() ? Clipboard.GetImage() as BitmapSource : null;
            }
            catch
            {
            }
            if (image == null)
            {
                Post(new { type = "paste-file-stored", requestId, error = "no image in clipboard" });
                return;
            }
            if (image.CanFreeze)
            {
                image.Freeze();
            }
            _ = Task.Run(async () =>
            {
                try
                {
                    string path;
                    if (MirrorClientService.IsMirrorId(id))
                    {
                        using var ms = new MemoryStream();
                        var encoder = new PngBitmapEncoder();
                        encoder.Frames.Add(BitmapFrame.Create(image));
                        encoder.Save(ms);
                        ms.Position = 0;
                        path = await _mirror.UploadStreamAsync(ms, $"paste-{Guid.NewGuid():N}.png").ConfigureAwait(false);
                    }
                    else
                    {
                        path = PasteFileStore.SaveImage(image);
                    }
                    Diag.Log("bridge", $"clipboard-image stored path={path}", null);
                    Post(new { type = "paste-file-stored", requestId, path });
                }
                catch (Exception ex)
                {
                    Diag.Log("bridge", $"clipboard-image store failed: {ex.Message}", null);
                    Post(new { type = "paste-file-stored", requestId, error = ex.Message });
                }
            });
        });
    }

    private void Post(object payload)
    {
        if (_disposed)
        {
            return;
        }

        var json = JsonSerializer.Serialize(payload, JsonOptions);
        _dispatcher.BeginInvoke(() =>
        {
            if (_disposed)
            {
                return;
            }

            try
            {
                _webView.PostWebMessageAsJson(json);
            }
            catch (ObjectDisposedException)
            {
            }
            catch (InvalidOperationException)
            {
            }
        });
    }

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int dwProcessId);
}
