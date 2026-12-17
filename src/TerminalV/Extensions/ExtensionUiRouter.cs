using System.IO;

namespace TerminalV.Extensions;

/// <summary>
/// Thread-safe static asset router mapping virtual extension origins
/// (<c>&lt;id&gt;.extensions.terminalv.local</c> and <c>r{gen}.&lt;id&gt;.extensions.terminalv.local</c>)
/// to their <c>ui/</c> directories for WebView2 <c>WebResourceRequested</c>.
/// WebView2 virtual-host folder mappings are bound per document navigation and ignore
/// mappings added at runtime after navigation, whereas a wildcard
/// <c>WebResourceRequested</c> filter serves newly installed or generation-bumped extensions live.
/// </summary>
internal sealed class ExtensionUiRouter
{
    internal const string HostSuffix = ".extensions.terminalv.local";

    private volatile IReadOnlyDictionary<string, string> _hosts =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    public void UpdateMappings(IEnumerable<(string Host, string Directory)> mappings)
    {
        var next = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (host, directory) in mappings)
        {
            if (string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(directory))
                continue;
            next[host] = NormalizeRoot(directory);
        }
        _hosts = next;
    }

    public static bool IsExtensionRequest(string? uriString)
        => Uri.TryCreate(uriString, UriKind.Absolute, out var uri)
           && uri.Scheme == Uri.UriSchemeHttps
           && uri.Host.EndsWith(HostSuffix, StringComparison.OrdinalIgnoreCase);

    public bool TryResolveFile(string? uriString, out string filePath, out string contentType)
    {
        filePath = string.Empty;
        contentType = "application/octet-stream";

        if (!Uri.TryCreate(uriString, UriKind.Absolute, out var uri)
            || uri.Scheme != Uri.UriSchemeHttps
            || !uri.Host.EndsWith(HostSuffix, StringComparison.OrdinalIgnoreCase))
            return false;

        var snapshot = _hosts;
        if (!snapshot.TryGetValue(uri.Host, out var fullRoot))
            return false;

        string relative;
        try
        {
            relative = Uri.UnescapeDataString(uri.AbsolutePath).TrimStart('/');
        }
        catch (UriFormatException)
        {
            return false;
        }

        if (string.IsNullOrWhiteSpace(relative)
            || relative.Contains(':', StringComparison.Ordinal)
            || relative.Contains('\\', StringComparison.Ordinal))
            return false;

        var segments = relative.Split('/');
        foreach (var segment in segments)
        {
            if (string.IsNullOrEmpty(segment) || segment is "." or "..")
                return false;
        }

        var candidate = Path.GetFullPath(Path.Combine(fullRoot, string.Join(Path.DirectorySeparatorChar, segments)));
        if (!candidate.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
            return false;

        if (!File.Exists(candidate))
            return false;

        filePath = candidate;
        contentType = ContentTypeForExtension(Path.GetExtension(candidate));
        return true;
    }

    private static string NormalizeRoot(string directory)
    {
        var full = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return full + Path.DirectorySeparatorChar;
    }

    private static string ContentTypeForExtension(string extension) => extension.ToLowerInvariant() switch
    {
        ".js" or ".mjs" => "text/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        ".html" or ".htm" => "text/html; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".jpg" or ".jpeg" => "image/jpeg",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        ".ico" => "image/x-icon",
        ".woff2" => "font/woff2",
        ".woff" => "font/woff",
        ".ttf" => "font/ttf",
        ".wasm" => "application/wasm",
        ".txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream"
    };
}
