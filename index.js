#!/usr/bin/env node
{ const w = process.stderr.write; process.stderr.write = (chunk, ...args) => typeof chunk === 'string' && chunk.includes('DeprecationWarning') ? true : w.apply(process.stderr, [chunk, ...args]); }


// ========= 运行参数（可用环境变量覆盖） =========


const UUID = process.env.UUID || "38999dac-1fae-42fc-bc5e-338365637a8a";                                                  // 自定义 UUID（推荐填写，留空则自动生成并写入本地缓存）

// 兼容旧环境变量名 ARGO_*，同时支持更中性的新名称
const RELAY_PORT = process.env.RELAY_PORT || process.env.ARGO_PORT || "8001";          // 本地回源端口（仅 127.0.0.1）
const RELAY_HOST = process.env.RELAY_HOST || process.env.ARGO_DOMAIN || "nd.unlock.de5.net";            // 对外域名
const RELAY_TOKEN = process.env.RELAY_TOKEN || process.env.ARGO_AUTH || "eyJhIjoiM2Q1MzFmZGRiM2I2Y2Y5YTdhMzZjNjM2MDA2NDY5ZGQiLCJ0IjoiMDA5MTIyMTYtMTNjNC00NWFkLWJlNDUtNzBmMDIwZjhmMmFiIiwicyI6Ik5tVTJZek13WVdVdFltRXhPUzAwTlRRMUxXRTNaall0TTJNMFlXUXdNelV3TURNeiJ9";            // 隧道 Token
const RELAY_PROTO = process.env.RELAY_PROTO || process.env.ARGO_PROTOCOL || "quic";    // http2 或 quic
const RELAY_CONN = process.env.RELAY_CONN || process.env.ARGO_CONNECTIONS || "1";      // 连接数（http2 建议 ≤4，quic 建议 1）

const EDGE_HOST = process.env.EDGE_HOST || process.env.CFIP || "saas.sin.fan";   // 客户端优选地址
const EDGE_PORT = process.env.EDGE_PORT || process.env.CFPORT || 443;


// ============================ 参数结束 ===============================

const FILE_PATH = process.env.FILE_PATH || ".tmp";
const URL_FILE_PATH = process.env.URL_FILE_PATH || "sub.txt";

const http = require("http");
const https = require("https");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");
const { spawn, execSync } = require("child_process");

const log = (msg) => process.stdout.write(msg + "\n");

const iataMap = {
  HKG: "香港", TPE: "台湾", NRT: "日本", HND: "日本", KIX: "日本",
  ICN: "韩国", SIN: "新加坡", BKK: "泰国", MNL: "菲律宾", SGN: "越南",
  LAX: "美国", DFW: "美国", SJC: "美国", SEA: "美国", JFK: "美国", ORD: "美国",
  LHR: "英国", FRA: "德国", CDG: "法国", AMS: "荷兰", HEL: "芬兰"
};

const totalMemMB = Math.round(os.totalmem() / 1024 / 1024);
let coreMemLimit, edgeMemLimit, dynamicGOGC, dynamicProcs;

if (totalMemMB <= 160) {
  coreMemLimit = "20MiB";
  edgeMemLimit = "45MiB";
  dynamicGOGC = "400";
  dynamicProcs = "1";
} else if (totalMemMB < 256) {
  coreMemLimit = "40MiB";
  edgeMemLimit = "90MiB";
  dynamicGOGC = "250";
  dynamicProcs = "1";
} else if (totalMemMB < 352) {
  coreMemLimit = "65MiB";
  edgeMemLimit = "130MiB";
  dynamicGOGC = "300";
  dynamicProcs = "1";
} else if (totalMemMB < 448) {
  coreMemLimit = "65MiB";
  edgeMemLimit = "140MiB";
  dynamicGOGC = "220";
  dynamicProcs = "1";
} else if (totalMemMB < 576) {
  coreMemLimit = "80MiB";
  edgeMemLimit = "160MiB";
  dynamicGOGC = "200";
  dynamicProcs = "1";
} else {
  coreMemLimit = "200MiB";
  edgeMemLimit = "350MiB";
  dynamicGOGC = "200";
  dynamicProcs = process.env.GOMAXPROCS || "2";
}

const GO_BASE_ENV = {
  ...process.env,
  GODEBUG: "madvdontneed=1,netdns=go,cgocheck=0",
  GOMAXPROCS: String(dynamicProcs),
  GOGC: String(dynamicGOGC)
};

if (!fs.existsSync(FILE_PATH)) fs.mkdirSync(FILE_PATH, { recursive: true });

const uuidFilePath = path.join(FILE_PATH, "uuid.txt");
const seed = process.env.MACHINE_SEED || os.hostname() || "fixed-seed";

const genUUID = (s) => {
  const h = crypto.createHash("md5").update(s + "-uuid").digest("hex");
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-${(parseInt(h.slice(16,18), 16) & 0x3f | 0x80).toString(16)}${h.slice(18,20)}-${h.slice(20,32)}`;
};

// UUID 优先级：环境变量/顶部配置 > 本地缓存文件 > 按 seed 生成并持久化
let FINAL_UUID = (UUID || "").trim();
if (!FINAL_UUID) {
  if (fs.existsSync(uuidFilePath)) {
    FINAL_UUID = fs.readFileSync(uuidFilePath, "utf-8").trim();
  } else {
    FINAL_UUID = genUUID(seed);
    try {
      fs.writeFileSync(uuidFilePath, FINAL_UUID, "utf-8");
    } catch (e) {}
  }
} else {
  try {
    fs.writeFileSync(uuidFilePath, FINAL_UUID, "utf-8");
  } catch (e) {}
}
FINAL_UUID = FINAL_UUID.toLowerCase();

// path 使用较短、不带协议特征的形式，降低特征匹配概率
const RELAY_PATH = `/${FINAL_UUID.slice(0, 8)}`;

const coreBin = path.join(FILE_PATH, "web");
const edgeBin = path.join(FILE_PATH, "bot");
const coreCfgPath = path.join(FILE_PATH, "core.json");

const isArm = ["arm", "arm64", "aarch64"].includes(os.arch());
const CORE_VER = "25.1.30";

const coreZipUrl = `https://github.com/XTLS/Xray-core/releases/download/v${CORE_VER}/Xray-linux-${isArm ? "arm64-v8a" : "64"}.zip`;
const edgeBinUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${isArm ? "arm64" : "amd64"}`;

let coreProc = null;
let edgeProc = null;
let isExiting = false;

function downloadFile(urlStr, targetPath) {
  return new Promise((resolve, reject) => {
    const client = urlStr.startsWith("https") ? https : http;
    const req = client.get(urlStr, { headers: { "User-Agent": "Mozilla/5.0" } }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode)) {
        req.destroy();
        return downloadFile(res.headers.location, targetPath).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        req.destroy();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const file = fs.createWriteStream(targetPath);
      res.pipe(file);
      file.on("finish", () => { file.close(() => { req.destroy(); resolve(); }); });
    });
    req.on("error", (err) => { req.destroy(); try { fs.unlinkSync(targetPath); } catch (e) {} reject(err); });
  });
}

async function startCore() {
  if (isExiting) return;
  try {
    if (!fs.existsSync(coreBin)) {
      log("[INFO] 准备运行组件...");
      const tempZip = path.join(FILE_PATH, "pkg.zip");
      await downloadFile(coreZipUrl, tempZip);
      const extractScriptPath = path.join(FILE_PATH, "extract.py");
      const pyCode = `
import zipfile, sys
try:
    with zipfile.ZipFile(sys.argv[1], 'r') as z:
        z.extract('xray', sys.argv[2])
    print("SUCCESS")
except Exception as e:
    print(f"ERROR: {e}", file=sys.stderr)
    sys.exit(1)
`;
      fs.writeFileSync(extractScriptPath, pyCode, "utf-8");

      let extracted = false;
      for (const py of ["python3", "python"]) {
        try {
          execSync(`${py} "${extractScriptPath}" "${tempZip}" "${FILE_PATH}"`, { stdio: "ignore" });
          extracted = true;
          break;
        } catch (e) {}
      }
      try { fs.unlinkSync(extractScriptPath); } catch (e) {}

      if (!extracted) {
        throw new Error("缺少解压环境（python3/python），无法继续");
      }

      const extractedPath = path.join(FILE_PATH, "xray");
      if (fs.existsSync(extractedPath)) {
        if (fs.existsSync(coreBin)) fs.unlinkSync(coreBin);
        fs.renameSync(extractedPath, coreBin);
      } else {
        throw new Error("组件解压后未找到目标文件");
      }

      try { fs.unlinkSync(tempZip); } catch (e) {}
    }
    fs.chmodSync(coreBin, 0o775);

    coreProc = spawn(coreBin, ["run", "-c", coreCfgPath], {
      env: Object.assign({}, GO_BASE_ENV, { GOMEMLIMIT: coreMemLimit }),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true
    });

    coreProc.on("exit", (code) => {
      if (isExiting) return;
      log(`[WARN] 核心进程退出 (${code})，稍后重试...`);
      setTimeout(() => { startCore().catch(e => log(`[ERR] ${e.message}`)); }, 3000);
    });

  } catch (err) {
    log(`[ERR] 核心启动失败: ${err.message}，稍后重试...`);
    if (!isExiting) setTimeout(startCore, 5000);
  }
}

async function startEdge(edgeArgs) {
  if (isExiting) return;
  try {
    if (!fs.existsSync(edgeBin)) {
      log("[INFO] 准备边缘组件...");
      await downloadFile(edgeBinUrl, edgeBin);
    }
    fs.chmodSync(edgeBin, 0o775);

    log("[INFO] 参数完整，启动中...");

    edgeProc = spawn(edgeBin, [...edgeArgs], {
      env: Object.assign({}, GO_BASE_ENV, { GOMEMLIMIT: edgeMemLimit }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });

    const activeConnectionsMap = new Map();
    let rl = readline.createInterface({ input: edgeProc.stderr });

    const detachStream = () => {
      try {
        if (rl) {
          rl.removeListener("line", onLineHandler);
          rl.close();
          rl = null;
        }
        if (edgeProc && edgeProc.stderr) {
          edgeProc.stderr.removeAllListeners("data");
          edgeProc.stderr.resume();
        }
        activeConnectionsMap.clear();
      } catch (e) {}
    };

    const onLineHandler = (chunk) => {
      const cleanLine = chunk.replace(/\u001b\[[0-9;]*m/g, "");

      const connMatch = cleanLine.match(/connIndex=(\d+)/i) || cleanLine.match(/"connIndex":(\d+)/i);
      const locMatch = cleanLine.match(/(?:location|region)["=:\s]+([a-zA-Z0-9]{3,4})/i) ||
                       cleanLine.match(/Registered tunnel connection.*?\b([A-Z0-9]{3,4})\b/i);

      if (locMatch) {
        const rawCode = locMatch[1].toUpperCase();
        const iataCode = rawCode.replace(/[0-9]/g, "");
        const country = iataMap[iataCode] || iataCode;
        const connId = connMatch ? connMatch[1] : String(activeConnectionsMap.size);

        if (!activeConnectionsMap.has(connId)) {
          activeConnectionsMap.set(connId, rawCode);
          log(`[INFO] 边缘已就绪：${rawCode}（${country}）`);
        }
      }
    };

    rl.on("line", onLineHandler);
    setTimeout(detachStream, 60000);

    edgeProc.on("exit", (code, signal) => {
      if (isExiting) return;
      log(`[WARN] 边缘进程退出 (${code}/${signal})，稍后重连...`);
      setTimeout(() => startEdge(edgeArgs), 3000);
    });

  } catch (err) {
    log(`[ERR] 边缘启动失败: ${err.message}，稍后重试...`);
    if (!isExiting) setTimeout(() => startEdge(edgeArgs), 5000);
  }
}

async function main() {
  const hostTrim = RELAY_HOST.trim();
  const tokenTrim = RELAY_TOKEN.trim();
  const portTrim = String(RELAY_PORT).trim();

  const ready = Boolean(
    portTrim !== "" && portTrim !== "0" &&
    hostTrim.length > 0 &&
    tokenTrim.length > 30
  );

  if (!ready) {
    log("[EXIT] 缺少必要参数（RELAY_HOST / RELAY_TOKEN，或兼容的 ARGO_DOMAIN / ARGO_AUTH）。");
    process.exit(0);
  }

  // 清理可能残留的旧进程
  try {
    execSync("pkill -9 -f sing-box || pkill -9 -f xray || pkill -9 -f cloudflared || true", { stdio: "ignore" });
  } catch (e) {}

  let globalLinks = [];

  log(`[INFO] id=${FINAL_UUID}`);
  log(`[INFO] path=${RELAY_PATH}`);

  const coreConfig = {
    log: { loglevel: "none" },
    inbounds: [
      {
        port: parseInt(RELAY_PORT),
        listen: "127.0.0.1",
        protocol: "vless",
        settings: { clients: [{ id: FINAL_UUID }], decryption: "none" },
        streamSettings: {
          network: "xhttp",
          security: "none",
          xhttpSettings: { path: RELAY_PATH, mode: "auto", scMaxConcurrentStreams: 16 }
        }
      }
    ],
    outbounds: [{ protocol: "freedom", tag: "direct" }]
  };

  fs.writeFileSync(coreCfgPath, JSON.stringify(coreConfig, null, 2));
  log(`[INFO] 本地服务已加载，端口 ${RELAY_PORT}`);
  await startCore();

  const edgeArgs = [
    "tunnel",
    "--no-autoupdate",
    "--retries", "5",
    "--grace-period", "1s",
    "--protocol", RELAY_PROTO.toLowerCase(),
    "--ha-connections", RELAY_CONN,
    "run",
    "--token", tokenTrim
  ];

  await startEdge(edgeArgs);

  // 节点备注去掉协议/项目特征字样，仅保留简单区分
  const linkH2 = `vless://${FINAL_UUID}@${EDGE_HOST}:${EDGE_PORT}?encryption=none&security=tls&alpn=h2&sni=${hostTrim}&fp=chrome&type=xhttp&mode=auto&host=${hostTrim}&path=${encodeURIComponent(RELAY_PATH)}#node-h2`;
  const linkH3 = `vless://${FINAL_UUID}@${EDGE_HOST}:${EDGE_PORT}?encryption=none&security=tls&alpn=h3&sni=${hostTrim}&fp=chrome&type=xhttp&mode=auto&host=${hostTrim}&path=${encodeURIComponent(RELAY_PATH)}#node-h3`;
  globalLinks.push(linkH2);
  globalLinks.push(linkH3);

  if (globalLinks.length > 0) {
    const base64Sub = Buffer.from(globalLinks.join("\r\n")).toString("base64");
    const consoleFormatted = `====================== SUB ======================\n${base64Sub}\n================================================`;

    log(`\n${consoleFormatted}`);
    try {
      fs.writeFileSync(URL_FILE_PATH, consoleFormatted, "utf-8");
      log(`[INFO] 已写入 ${URL_FILE_PATH}`);
    } catch (e) {}
  }

  const cleanup = () => {
    isExiting = true;
    try { if (coreProc) coreProc.kill("SIGKILL"); } catch (e) {}
    try { if (edgeProc) edgeProc.kill("SIGKILL"); } catch (e) {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.stdin.resume();
}

main().catch((err) => { log(`[ERR] ${err.message}`); process.exit(1); });
