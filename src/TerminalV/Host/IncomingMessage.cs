using TerminalV.Data;
using System.Text.Json;

namespace TerminalV.Host;

internal sealed class IncomingMessage
{
    public string? Type { get; set; }
    public string? Id { get; set; }
    public string? Data { get; set; }
    public string? RequestId { get; set; }
    public string? ExtensionId { get; set; }
    public string? Method { get; set; }
    public JsonElement? Args { get; set; }
    public bool Enabled { get; set; }
    public bool StartMenu { get; set; }
    public bool Desktop { get; set; }
    // Nullable so a JSON null from the WebView does not throw in System.Text.Json.
    public int? Cols { get; set; }
    public int? Rows { get; set; }
    public List<SessionRecord>? Sessions { get; set; }
    public List<PaneLayout>? Layouts { get; set; }
    public string? Cwd { get; set; }
    public string? Shell { get; set; }
    public string? StartupCommand { get; set; }
    public string? WslDistribution { get; set; }
    public List<LaunchProfile>? Profiles { get; set; }
    public string? Uri { get; set; }
    public string? Url { get; set; }
    public string? Token { get; set; }
    public bool Tailnet { get; set; }
    public string? Source { get; set; }
    public string? FileName { get; set; }
}
