using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace TerminalV.Gateway;

internal sealed record TailnetPeerInfo(
    string Name,
    string HostName,
    string Ip,
    string Os,
    string Url,
    bool GatewayReachable,
    bool Approved);

internal sealed record TailnetDiscoveryResult(
    bool Available,
    string? State,
    TailnetPeerInfo[] Peers,
    string? Error = null);

/// <summary>
/// Discovers online peers from the local Tailscale CLI (<c>tailscale status --json</c>)
/// and probes each Windows peer's TerminalV mirror gateway (<c>/terminalv/info</c>).
/// </summary>
internal static class TailnetPeerDiscovery
{
    public static async Task<TailnetDiscoveryResult> DiscoverAsync(
        int port = 5454,
        CancellationToken ct = default)
    {
        var cli = FindTailscaleCli();
        if (cli is null)
            return new TailnetDiscoveryResult(false, "missing", [], "Tailscale не найден на этом ПК.");

        string json;
        try
        {
            using var process = Process.Start(new ProcessStartInfo(cli, "status --json")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = System.Text.Encoding.UTF8,
                StandardErrorEncoding = System.Text.Encoding.UTF8
            }) ?? throw new InvalidOperationException("Не удалось запустить tailscale.exe.");

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            var stdoutTask = process.StandardOutput.ReadToEndAsync(timeout.Token);
            var stderrTask = process.StandardError.ReadToEndAsync(timeout.Token);
            await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
            json = await stdoutTask.ConfigureAwait(false);
            var stderr = await stderrTask.ConfigureAwait(false);
            if (process.ExitCode != 0 || string.IsNullOrWhiteSpace(json))
            {
                var err = string.IsNullOrWhiteSpace(stderr) ? "tailscale status вернул ошибку." : stderr.Trim();
                return new TailnetDiscoveryResult(false, "error", [], err);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return new TailnetDiscoveryResult(false, "error", [], ex.Message);
        }

        var (state, rawPeers) = ParseStatusJson(json, port);
        if (!string.Equals(state, "Running", StringComparison.OrdinalIgnoreCase))
            return new TailnetDiscoveryResult(false, state, [], $"Tailscale не активен ({state ?? "unknown"}).");

        if (rawPeers.Length == 0)
            return new TailnetDiscoveryResult(true, state, []);

        using var http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(1200) };
        var probed = await Task.WhenAll(rawPeers.Select(p => ProbePeerAsync(http, p, port, ct))).ConfigureAwait(false);
        var ordered = probed
            .OrderByDescending(p => p.GatewayReachable)
            .ThenByDescending(p => p.Approved)
            .ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ToArray();
        return new TailnetDiscoveryResult(true, state, ordered);
    }

    internal static (string? BackendState, TailnetPeerInfo[] Peers) ParseStatusJson(string json, int port = 5454)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        var state = root.TryGetProperty("BackendState", out var bs) && bs.ValueKind == JsonValueKind.String
            ? bs.GetString()
            : null;

        if (!root.TryGetProperty("Peer", out var peersObj) || peersObj.ValueKind != JsonValueKind.Object)
            return (state, []);

        var peers = new List<TailnetPeerInfo>();
        foreach (var prop in peersObj.EnumerateObject())
        {
            var peer = prop.Value;
            if (peer.ValueKind != JsonValueKind.Object) continue;
            var online = peer.TryGetProperty("Online", out var onEl) && onEl.ValueKind == JsonValueKind.True;
            if (!online) continue;

            var os = peer.TryGetProperty("OS", out var osEl) && osEl.ValueKind == JsonValueKind.String
                ? osEl.GetString() ?? ""
                : "";
            if (!string.Equals(os, "windows", StringComparison.OrdinalIgnoreCase))
                continue;

            var ip = FirstIpv4OrAny(peer);
            if (string.IsNullOrWhiteSpace(ip)) continue;

            var hostName = peer.TryGetProperty("HostName", out var hnEl) && hnEl.ValueKind == JsonValueKind.String
                ? hnEl.GetString() ?? ip
                : ip;
            var urlHost = ip.Contains(':', StringComparison.Ordinal) ? $"[{ip}]" : ip;
            peers.Add(new TailnetPeerInfo(hostName, hostName, ip, os, $"ws://{urlHost}:{port}", false, false));
        }

        return (state, peers.ToArray());
    }

    private static async Task<TailnetPeerInfo> ProbePeerAsync(HttpClient http, TailnetPeerInfo peer, int port, CancellationToken ct)
    {
        var urlHost = peer.Ip.Contains(':', StringComparison.Ordinal) ? $"[{peer.Ip}]" : peer.Ip;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, $"http://{urlHost}:{port}/terminalv/info");
            req.Headers.Authorization = new AuthenticationHeaderValue("Tailscale");
            using var resp = await http.SendAsync(req, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
                return peer;

            var body = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var protocol = root.TryGetProperty("protocol", out var pEl) ? pEl.GetString() : null;
            if (protocol != "terminalv-tailnet-v1")
                return peer;

            var name = root.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String
                && !string.IsNullOrWhiteSpace(nEl.GetString())
                ? nEl.GetString()!
                : peer.HostName;
            var approved = root.TryGetProperty("approved", out var aEl) && aEl.ValueKind == JsonValueKind.True;
            return peer with { Name = name, GatewayReachable = true, Approved = approved };
        }
        catch
        {
            return peer;
        }
    }

    private static string? FirstIpv4OrAny(JsonElement peer)
    {
        if (!peer.TryGetProperty("TailscaleIPs", out var ips) || ips.ValueKind != JsonValueKind.Array)
            return null;
        string? first = null;
        foreach (var item in ips.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) continue;
            var val = item.GetString();
            if (string.IsNullOrWhiteSpace(val)) continue;
            first ??= val;
            if (!val.Contains(':', StringComparison.Ordinal))
                return val;
        }
        return first;
    }

    private static string? FindTailscaleCli()
    {
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrWhiteSpace(programFiles))
        {
            var standard = Path.Combine(programFiles, "Tailscale", "tailscale.exe");
            if (File.Exists(standard)) return standard;
        }

        var pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathEnv)) return null;
        foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            var candidate = Path.Combine(dir.Trim(), "tailscale.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }
}
