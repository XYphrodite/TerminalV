using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;

namespace TerminalV.Extensions;

/// <summary>
/// Runs all extension DLLs inside a dedicated child process (`--extensions-host`),
/// so stopping or restarting this process releases every OS DLL lock without closing TerminalV.
/// Kept WPF-free so TerminalV.Extensions.Tests can compile and launch it directly.
/// </summary>
internal static class ExtensionHostProcess
{
    public static async Task<int> RunAsync(
        string extensionsRoot,
        string dataRoot,
        int uiGeneration,
        string pipeName,
        string? updateBaseUrl = null,
        Action? onShutdown = null)
    {
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        await pipe.ConnectAsync(15_000).ConfigureAwait(false);

        using var reader = new StreamReader(pipe, Encoding.UTF8, false, 65536, leaveOpen: true);
        using var writer = new StreamWriter(pipe, new UTF8Encoding(false), 65536, leaveOpen: true)
        {
            AutoFlush = true
        };
        var writeGate = new object();
        var stopCts = new CancellationTokenSource();

        void Send(object message)
        {
            string line;
            try { line = JsonSerializer.Serialize(message, ExtensionManifest.Json); }
            catch { return; }
            lock (writeGate)
            {
                try { writer.WriteLine(line); }
                catch { }
            }
        }

        // Exit promptly if the parent TerminalV process crashes or closes stdin.
        _ = Task.Run(async () =>
        {
            try
            {
                using var stdin = Console.OpenStandardInput();
                var buffer = new byte[64];
                while (await stdin.ReadAsync(buffer, stopCts.Token).ConfigureAwait(false) > 0) { }
            }
            catch { }
            finally { try { stopCts.Cancel(); } catch { } }
        });

        ExtensionManager? manager = null;
        try
        {
            manager = new ExtensionManager(
                extensionsRoot,
                dataRoot,
                payload => Send(new { op = "post", payload }),
                (id, message) => Send(new { op = "log", id, message }),
                updateBaseUrl,
                autoCheckUpdates: true,
                applyPendingOnStart: false,
                uiGeneration: uiGeneration);

            Send(new { op = "ready" });

            while (!stopCts.IsCancellationRequested)
            {
                string? line;
                try { line = await reader.ReadLineAsync(stopCts.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
                catch (IOException) { break; }
                if (line is null) break;
                if (string.IsNullOrWhiteSpace(line)) continue;

                try
                {
                    using var doc = JsonDocument.Parse(line);
                    var root = doc.RootElement;
                    var op = root.TryGetProperty("op", out var opProp) && opProp.ValueKind == JsonValueKind.String
                        ? opProp.GetString() : null;
                    if (op == "shutdown") break;
                    if (op != "handle") continue;

                    var type = Str(root, "type") ?? "";
                    var extId = Str(root, "extensionId");
                    var requestId = Str(root, "requestId");
                    var method = Str(root, "method");
                    JsonElement? args = root.TryGetProperty("args", out var argsProp)
                        && argsProp.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null)
                        ? argsProp.Clone() : null;
                    var enabled = root.TryGetProperty("enabled", out var enProp)
                        && enProp.ValueKind == JsonValueKind.True;

                    _ = Task.Run(() => manager.HandleAsync(type, extId, requestId, method, args, enabled));
                }
                catch { /* ignore malformed lines */ }
            }
        }
        finally
        {
            try { stopCts.Cancel(); } catch { }
            if (manager is not null)
            {
                try { await manager.StopAsync().WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false); }
                catch { }
            }
            stopCts.Dispose();
            try { onShutdown?.Invoke(); } catch { }
        }
        return 0;
    }

    private static string? Str(JsonElement element, string name)
        => element.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String
            ? prop.GetString() : null;
}
