// server 回归测试用的可切换桥接器替身：只认 op，按环境变量返回不同的成功/失败形状。
//
// 为什么需要它：server.mjs 里这几条缺陷都发生在「桥接器回了什么」之后 —— 检查没跑成
// 仍回 pass、没项目却让模型去 launch、both 出图失败被吞、回退建页不释放占位、
// launch 只给 path、台账目录被 "." / ".." 带出 projects/。用真 EPLAN 测要挪窗口、
// 可能撞模态框；用替身按环境变量切换，离线就能把每条路走一遍。
//
// 编译（test/server-guards-offline.mjs 会自动编到临时目录）：
//   csc /nologo /target:exe /out:test\fixture-bridge.exe test\fixture-bridge.cs
//
// 环境变量：
//   FIXTURE_STATUS   no-project（默认）| starting | ready | error
//   FIXTURE_CHECK    ok（默认）| error
//   FIXTURE_INSPECT  empty（默认）| devices | error
//   FIXTURE_LOOK     ok（默认）| error
using System;
using System.IO;
using System.Text.RegularExpressions;

internal static class FixtureBridge
{
    private const string OnePixelPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    private static int Main()
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        string dir = Path.Combine(Path.GetTempPath(), "eplan-fixture");
        Directory.CreateDirectory(dir);
        string png = Path.Combine(dir, "fixture-page.png");
        if (!File.Exists(png)) File.WriteAllBytes(png, Convert.FromBase64String(OnePixelPng));

        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            string id = Pick(line, "\"id\"\\s*:\\s*\"([^\"]+)\"");
            string op = Pick(line, "\"op\"\\s*:\\s*\"([^\"]+)\"");
            string argsRaw = RawArgs(line);
            string reply;
            try
            {
                reply = Handle(id, op, argsRaw, png);
            }
            catch (Exception ex)
            {
                reply = Error(id, "FIXTURE_ERROR", ex.Message);
            }
            Console.WriteLine(reply);
            Console.Out.Flush();
        }
        return 0;
    }

    private static string Handle(string id, string op, string argsRaw, string png)
    {
        string statusMode = Env("FIXTURE_STATUS");
        string checkMode = Env("FIXTURE_CHECK");
        string inspectMode = Env("FIXTURE_INSPECT");
        string lookMode = Env("FIXTURE_LOOK");

        switch (op)
        {
            case "status":
                if (statusMode == "error") return Error(id, "EPLAN_TIMEOUT", "status 探针超时");
                if (statusMode == "ready")
                    return Ok(id, "{\"unit\":\"mm\",\"ready\":true,\"currentProject\":{\"name\":\"Demo\",\"path\":\"C:\\\\work\\\\Demo.elk\",\"pageCount\":1},\"openProjects\":[{\"name\":\"Demo\",\"isCurrent\":true}],\"visiblePage\":\"=MI/1\"}");
                if (statusMode == "starting")
                    return Ok(id, "{\"unit\":\"mm\",\"ready\":false,\"currentProject\":{\"name\":\"Demo\",\"path\":\"C:\\\\work\\\\Demo.elk\",\"pageCount\":1},\"openProjects\":[{\"name\":\"Demo\",\"isCurrent\":true}]}");
                // 宿主真实形状：EPLAN 连着、没加载项目时 ready:false + currentProject:null，不写 eplanCode。
                return Ok(id, "{\"unit\":\"mm\",\"ready\":false,\"currentProject\":null,\"openProjects\":[],\"visiblePage\":null}");

            case "check":
                if (checkMode == "error") return Error(id, "EPLAN_TIMEOUT", "EPLAN 主线程没回话（check 探针超时）");
                return Ok(id, "{\"page\":\"=A/1\",\"project\":\"Demo\",\"problems\":[],\"warnings\":[],\"info\":[]}");

            case "inspect":
                if (inspectMode == "error") return Error(id, "EPLAN_BLOCKED_BY_DIALOG", "EPLAN 被一个对话框压着，inspect 没跑成");
                if (inspectMode == "devices")
                    return Ok(id, "{\"page\":\"=A/1\",\"pageType\":\"Schematic\",\"placementTotal\":0,\"placements\":[],\"functionTotal\":2,\"functions\":[{\"name\":\"=+Demo-F11\"},{\"name\":\"=+Demo-K21\"}],\"connections\":[]}");
                return Ok(id, "{\"page\":\"=A/1\",\"pageType\":\"Schematic\",\"placementTotal\":0,\"placements\":[],\"functionTotal\":0,\"functions\":[],\"connections\":[]}");

            case "look":
                if (lookMode == "error") return Error(id, "EPLAN_BLOCKED_BY_DIALOG", "EPLAN 被一个对话框压着，出图失败");
                return Ok(id, "{\"page\":\"=A/1\",\"project\":\"Demo\",\"pageType\":\"Schematic\",\"pageSize\":[420,297],\"theme\":\"dark\",\"imagePath\":" + Quote(png) + ",\"imageBytes\":68,\"renderMs\":7,\"counts\":{\"symbols\":2,\"wires\":1,\"texts\":0,\"graphics\":0}}");

            case "pages":
                return Ok(id, "{\"pages\":[{\"name\":\"=A/1\",\"size\":[420,297]}]}");

            case "page_create":
                return Ok(id, "{\"page\":\"=STUB/1\",\"created\":true,\"nodes\":2}");

            case "page_open":
                return Ok(id, "{\"page\":\"=STUB/1\",\"focusRequested\":false,\"visibleInTitle\":true}");

            case "page_delete":
                return Ok(id, "{\"deleted\":true,\"page\":\"=STUB/1\"}");

            case "launch":
                // 把收到什么参数原样回给测试，验证「只给 path 时也传了 project」。
                return Ok(id, "{\"receivedArgs\":" + argsRaw + "}");

            case "op_rollback":
            {
                string operation = Pick(argsRaw, "\"operation_id\"\\s*:\\s*\"([^\"]+)\"");
                if (operation.IndexOf("notundo", StringComparison.OrdinalIgnoreCase) >= 0)
                    return Ok(id, "{\"operation_id\":" + Quote(operation) + ",\"op\":\"page_delete\",\"project\":\"Demo\",\"page\":\"=STUB/NOTUNDO\",\"undone\":false,\"reason\":\"删页撤不了\"}");
                if (operation.IndexOf("already", StringComparison.OrdinalIgnoreCase) >= 0)
                    return Ok(id, "{\"operation_id\":" + Quote(operation) + ",\"op\":\"page_create\",\"project\":\"Demo\",\"page\":\"=STUB/ALREADY\",\"undone\":true,\"alreadyUndone\":true,\"note\":\"之前已经撤回过了\"}");
                return Ok(id, "{\"operation_id\":" + Quote(operation) + ",\"op\":\"page_create\",\"project\":\"Demo\",\"page\":\"=STUB/1\",\"undone\":true,\"action\":\"删掉这次建的页\"}");
            }

            default:
                return Ok(id, "{\"receivedArgs\":" + argsRaw + "}");
        }
    }

    /// <summary>取出请求里的 args JSON 原文：line 形如 {"id":..,"op":..,"args":{...}}。</summary>
    private static string RawArgs(string line)
    {
        int marker = line.IndexOf("\"args\":", StringComparison.Ordinal);
        if (marker < 0) return "null";
        int start = marker + 7;
        while (start < line.Length && line[start] == ' ') start++;
        int end = line.LastIndexOf('}');
        if (end <= start) return "null";
        return line.Substring(start, end - start).Trim();
    }

    private static string Ok(string id, string result)
    {
        return "{\"id\":" + Quote(id) + ",\"ok\":true,\"result\":" + result + "}";
    }

    private static string Error(string id, string code, string message)
    {
        return "{\"id\":" + Quote(id) + ",\"ok\":false,\"error\":{\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}}";
    }

    private static string Pick(string text, string pattern)
    {
        Match match = Regex.Match(text, pattern);
        return match.Success ? match.Groups[1].Value : string.Empty;
    }

    private static string Env(string name)
    {
        string value = Environment.GetEnvironmentVariable(name);
        return value == null ? string.Empty : value.Trim();
    }

    private static string Quote(string text)
    {
        return "\"" + text.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }
}
