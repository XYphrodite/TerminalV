using System.Collections.Concurrent;
using System.IO;
using System.Net.Http;
using System.Threading.Channels;
using TerminalV.Ssh;

namespace TerminalV.Gateway;

/// <summary>
/// Connects desktop TerminalV to another PC's mirror gateway (<see cref="GatewayServer"/>)
/// using <see cref="GatewayControlClient"/> and <see cref="GatewaySshSession"/> so remote
/// live sessions can be mirrored and controlled alongside local tabs.
/// </summary>
internal sealed class MirrorClientService : IDisposable
{
    public const string IdPrefix = "mirror:";

    private readonly Action<object> _post;
    private readonly Action<string, string> _log;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly ConcurrentDictionary<string, AttachedMirror> _attached = new(StringComparer.Ordinal);
    private readonly object _stateGate = new();
    private string? _url;
    private string? _token;
    private bool _tailnetIdentity;
    private MirrorSessionView[] _catalog = [];
    private int _epoch;
    private bool _disposed;

    public MirrorClientService(Action<object> post, Action<string, string> log)
    {
        _post = post ?? throw new ArgumentNullException(nameof(post));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    public static bool IsMirrorId(string? id)
        => id is not null && id.StartsWith(IdPrefix, StringComparison.Ordinal);

    public bool IsConnected
    {
        get { lock (_stateGate) return _url is not null; }
    }

    public string? ConnectedUrl
    {
        get { lock (_stateGate) return _url; }
    }

    public MirrorSessionView[] Catalog
    {
        get { lock (_stateGate) return _catalog; }
    }

    public static string NormalizeUrl(string? raw)
    {
        var trimmed = (raw ?? "").Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("Укажите адрес шлюза удалённого ПК.");

        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            trimmed = "ws://" + trimmed["http://".Length..];
        else if (trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            trimmed = "wss://" + trimmed["https://".Length..];
        else if (!trimmed.StartsWith("ws://", StringComparison.OrdinalIgnoreCase)
            && !trimmed.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            trimmed = "ws://" + trimmed;

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)
            || (uri.Scheme != "ws" && uri.Scheme != "wss")
            || string.IsNullOrWhiteSpace(uri.Host))
        {
            throw new ArgumentException("Некорректный адрес шлюза (пример: ws://100.64.0.10:5454).");
        }

        var builder = new UriBuilder(uri);
        if (uri.IsDefaultPort)
            builder.Port = 5454;
        return builder.Uri.GetLeftPart(UriPartial.Authority);
    }

    public async Task ConnectAsync(string? rawUrl, string? token, bool tailnetIdentity = false, CancellationToken ct = default)
    {
        var normalized = NormalizeUrl(rawUrl);
        var cleanToken = tailnetIdentity || string.IsNullOrWhiteSpace(token) ? null : token.Trim();

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_disposed) return;
            await DisconnectCoreAsync(postState: false).ConfigureAwait(false);

            if (tailnetIdentity)
                await EnsureTailnetPairedAsync(normalized, ct).ConfigureAwait(false);

            var sessions = await FetchCatalogAsync(normalized, cleanToken, tailnetIdentity, ct).ConfigureAwait(false);
            lock (_stateGate)
            {
                _url = normalized;
                _token = cleanToken;
                _tailnetIdentity = tailnetIdentity;
                _catalog = sessions;
            }
            _post(new
            {
                type = "mirror-state",
                status = "connected",
                url = normalized,
                host = HostLabel(normalized),
                tailnet = tailnetIdentity,
                sessions
            });
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log("connect", ex.Message);
            _post(new
            {
                type = "mirror-state",
                status = "error",
                url = normalized,
                host = HostLabel(normalized),
                error = ex.Message,
                sessions = Array.Empty<MirrorSessionView>()
            });
            throw;
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    public async Task RefreshAsync(CancellationToken ct = default)
    {
        string? url;
        string? token;
        bool tailnetIdentity;
        lock (_stateGate)
        {
            url = _url;
            token = _token;
            tailnetIdentity = _tailnetIdentity;
        }
        if (url is null) return;

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            lock (_stateGate)
            {
                url = _url;
                token = _token;
                tailnetIdentity = _tailnetIdentity;
            }
            if (_disposed || url is null) return;

            var sessions = await FetchCatalogAsync(url, token, tailnetIdentity, ct).ConfigureAwait(false);
            var activeIds = sessions.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
            foreach (var id in _attached.Keys.ToArray())
            {
                if (!activeIds.Contains(id) && _attached.TryRemove(id, out var stale))
                    await stale.DisposeAsync().ConfigureAwait(false);
            }

            lock (_stateGate)
            {
                _catalog = sessions;
            }
            _post(new
            {
                type = "mirror-state",
                status = "connected",
                url,
                host = HostLabel(url),
                sessions
            });
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log("refresh", ex.Message);
            _post(new
            {
                type = "mirror-state",
                status = "error",
                url,
                host = HostLabel(url),
                error = ex.Message,
                sessions = Catalog
            });
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    public async Task CreateRemoteSessionAsync(int cols = 80, int rows = 24, CancellationToken ct = default)
    {
        string? url;
        string? token;
        bool tailnetIdentity;
        lock (_stateGate)
        {
            url = _url;
            token = _token;
            tailnetIdentity = _tailnetIdentity;
        }
        if (url is null)
            throw new InvalidOperationException("Mirror не подключён.");

        string createdRemoteId;
        using (var client = new GatewayControlClient(url, token, tailnetIdentity: tailnetIdentity))
            createdRemoteId = await client.CreateAsync(cols, rows, ct).ConfigureAwait(false);

        await RefreshAsync(ct).ConfigureAwait(false);
        _post(new { type = "mirror-created", id = IdPrefix + createdRemoteId });
    }

    public async Task AttachAsync(string localId, int cols, int rows)
    {
        if (!IsMirrorId(localId)) return;
        string? url;
        string? token;
        bool tailnetIdentity;
        int epoch;
        lock (_stateGate)
        {
            url = _url;
            token = _token;
            tailnetIdentity = _tailnetIdentity;
            epoch = _epoch;
        }
        if (_disposed || url is null)
        {
            _post(new { type = "error", id = localId, message = "Mirror не подключён." });
            return;
        }

        if (_attached.TryRemove(localId, out var existing))
            await existing.DisposeAsync().ConfigureAwait(false);

        var remoteId = localId[IdPrefix.Length..];
        var options = new SshConnectionOptions
        {
            GatewayUrl = url,
            GatewayToken = token,
            GatewayTailnetIdentity = tailnetIdentity,
            MirrorSessionId = remoteId,
            Columns = Math.Clamp(cols, 1, 1000),
            Rows = Math.Clamp(rows, 1, 1000)
        };
        var session = new GatewaySshSession(localId, options);
        var entry = new AttachedMirror(session);

        session.DataReceived += data =>
        {
            if (IsCurrent(epoch, entry))
                _post(new { type = "data", id = localId, data, replay = false });
        };
        session.TerminalSizeChanged += (c, r) =>
        {
            if (IsCurrent(epoch, entry))
                _post(new { type = "pty-geometry", id = localId, cols = c, rows = r, remote = true });
        };
        session.Closed += code =>
        {
            if (IsCurrent(epoch, entry))
                _post(new { type = "exit", id = localId, code = code ?? 0 });
        };
        session.ErrorReceived += message =>
        {
            if (IsCurrent(epoch, entry))
                _post(new { type = "error", id = localId, message, retryAttach = true });
        };

        _attached[localId] = entry;
        try
        {
            await session.ConnectAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            if (_attached.TryGetValue(localId, out var current) && ReferenceEquals(current, entry))
                _post(new { type = "error", id = localId, message = ex.Message, retryAttach = true });
        }
    }

    public void Write(string localId, string data)
    {
        if (string.IsNullOrEmpty(data)) return;
        if (_attached.TryGetValue(localId, out var entry))
            entry.EnqueueWrite(data);
    }

    public void Resize(string localId, int cols, int rows)
    {
        if (_attached.TryGetValue(localId, out var entry))
            _ = entry.ResizeSafeAsync(cols, rows);
    }

    public void Detach(string localId)
    {
        if (_attached.TryRemove(localId, out var entry))
            _ = entry.DisposeAsync();
    }

    public async Task<string> UploadStreamAsync(Stream content, string fileName, CancellationToken ct = default)
    {
        string? url;
        string? token;
        bool tailnetIdentity;
        lock (_stateGate)
        {
            url = _url;
            token = _token;
            tailnetIdentity = _tailnetIdentity;
        }
        if (url is null)
            throw new InvalidOperationException("Mirror не подключён.");

        using var client = new GatewayControlClient(url, token, tailnetIdentity: tailnetIdentity);
        return await client.UploadAsync(content, fileName, cancellationToken: ct).ConfigureAwait(false);
    }

    public async Task DisconnectAsync()
    {
        await _lifecycleGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await DisconnectCoreAsync(postState: true).ConfigureAwait(false);
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    private async Task DisconnectCoreAsync(bool postState)
    {
        string? prevUrl;
        lock (_stateGate)
        {
            prevUrl = _url;
            _epoch++;
            _url = null;
            _token = null;
            _tailnetIdentity = false;
            _catalog = [];
        }

        foreach (var key in _attached.Keys.ToArray())
        {
            if (_attached.TryRemove(key, out var entry))
                await entry.DisposeAsync().ConfigureAwait(false);
        }

        if (postState)
        {
            _post(new
            {
                type = "mirror-state",
                status = "disconnected",
                url = prevUrl,
                host = HostLabel(prevUrl),
                sessions = Array.Empty<MirrorSessionView>()
            });
        }
    }

    private bool IsCurrent(int epoch, AttachedMirror entry)
    {
        lock (_stateGate)
        {
            if (_disposed || _epoch != epoch || _url is null) return false;
        }
        return !entry.IsDisposed;
    }

    private static async Task EnsureTailnetPairedAsync(string wsUrl, CancellationToken ct)
    {
        var baseUri = new UriBuilder(wsUrl);
        baseUri.Scheme = baseUri.Scheme == "wss" ? "https" : "http";
        var httpRoot = baseUri.Uri.GetLeftPart(UriPartial.Authority);

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(65) };
        using var infoReq = new HttpRequestMessage(System.Net.Http.HttpMethod.Get, httpRoot + "/terminalv/info");
        infoReq.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Tailscale");
        using var infoResp = await http.SendAsync(infoReq, ct).ConfigureAwait(false);
        if (infoResp.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            throw new InvalidOperationException("Удалённый ПК не распознал Tailscale-подключение.");
        infoResp.EnsureSuccessStatusCode();

        var infoJson = await infoResp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        using (var infoDoc = System.Text.Json.JsonDocument.Parse(infoJson))
        {
            if (infoDoc.RootElement.TryGetProperty("approved", out var appEl)
                && appEl.ValueKind == System.Text.Json.JsonValueKind.True)
                return;
        }

        using var pairReq = new HttpRequestMessage(System.Net.Http.HttpMethod.Post, httpRoot + "/terminalv/pair");
        pairReq.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Tailscale");
        using var pairResp = await http.SendAsync(pairReq, ct).ConfigureAwait(false);
        if (pairResp.StatusCode == System.Net.HttpStatusCode.Forbidden)
            throw new InvalidOperationException("Запрос доступа отклонён на удалённом ПК.");
        pairResp.EnsureSuccessStatusCode();
    }

    private static async Task<MirrorSessionView[]> FetchCatalogAsync(string url, string? token, bool tailnetIdentity, CancellationToken ct)
    {
        using var client = new GatewayControlClient(url, token, tailnetIdentity: tailnetIdentity);
        var catalog = await client.ListCatalogAsync(ct).ConfigureAwait(false);
        if (catalog.Sessions is { } items)
        {
            return items.Select(s => new MirrorSessionView(
                IdPrefix + s.Id,
                s.Id,
                string.IsNullOrWhiteSpace(s.Title) ? "Удалённая сессия" : s.Title,
                s.CustomTitle,
                "Mirror",
                s.Hidden,
                s.SortOrder,
                s.Active,
                s.Live)).ToArray();
        }

        return catalog.Ids.Select((id, index) => new MirrorSessionView(
            IdPrefix + id,
            id,
            "Удалённая сессия",
            null,
            "Mirror",
            false,
            index,
            false,
            true)).ToArray();
    }

    private static string HostLabel(string? url)
        => Uri.TryCreate(url, UriKind.Absolute, out var uri) ? uri.Authority : (url ?? "");

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        lock (_stateGate)
        {
            _epoch++;
            _url = null;
            _token = null;
            _tailnetIdentity = false;
            _catalog = [];
        }
        foreach (var key in _attached.Keys.ToArray())
        {
            if (_attached.TryRemove(key, out var entry))
                _ = entry.DisposeAsync();
        }
        _lifecycleGate.Dispose();
    }

    internal sealed record MirrorSessionView(
        string Id,
        string RemoteId,
        string Title,
        string? CustomTitle,
        string Group,
        bool Hidden,
        int SortOrder,
        bool Active,
        bool Live);

    private sealed class AttachedMirror
    {
        private readonly GatewaySshSession _session;
        private readonly Channel<string> _writes = Channel.CreateUnbounded<string>(
            new UnboundedChannelOptions { SingleReader = true });
        private readonly Task _writeLoop;
        private int _disposedFlag;

        public bool IsDisposed => Volatile.Read(ref _disposedFlag) != 0;

        public AttachedMirror(GatewaySshSession session)
        {
            _session = session;
            _writeLoop = Task.Run(WriteLoopAsync);
        }

        public void EnqueueWrite(string data)
        {
            if (!IsDisposed) _writes.Writer.TryWrite(data);
        }

        public async Task ResizeSafeAsync(int cols, int rows)
        {
            if (IsDisposed) return;
            try { await _session.ResizeAsync(cols, rows).ConfigureAwait(false); }
            catch { }
        }

        private async Task WriteLoopAsync()
        {
            try
            {
                await foreach (var data in _writes.Reader.ReadAllAsync().ConfigureAwait(false))
                {
                    if (IsDisposed) break;
                    try { await _session.WriteAsync(data).ConfigureAwait(false); }
                    catch { }
                }
            }
            catch { }
        }

        public async Task DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposedFlag, 1) != 0) return;
            _writes.Writer.TryComplete();
            try { await _writeLoop.WaitAsync(TimeSpan.FromMilliseconds(500)).ConfigureAwait(false); }
            catch { }
            _session.Dispose();
        }
    }
}
