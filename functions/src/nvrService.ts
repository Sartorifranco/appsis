/**
 * NVR Service para Cloud Functions (Hikvision ISAPI / Dahua CGI)
 *
 * NOTA: Cloud Functions corren en la nube de Google y NO pueden acceder a
 * NVRs en red local directamente. Este servicio es útil cuando:
 *   a) El NVR está expuesto a internet (no recomendado sin VPN)
 *   b) Hay una VPN entre el servidor de Cloud Functions y la red del NVR
 *   c) Se usa un relay MQTT/WebSocket como intermediario
 *
 * Para uso en red local → usar server/nvr-proxy.cjs en su lugar.
 */

import * as crypto from "crypto";
import * as https from "https";
import * as http from "http";

// Tipos compartidos con el frontend
export interface NvrChannel {
  id: number;
  videoStatus: string;
  recordMode: string;
  recording: boolean;
  online: boolean;
  error?: string;
}

export interface NvrHdd {
  id: string;
  status: string;
  capacityMB: number;
  freeMB: number;
}

export interface NvrStatusResult {
  hdds: NvrHdd[];
  channels: NvrChannel[];
  brand: string;
  hddError?: string | null;
  channelError?: string | null;
}

// ── Utilidades XML ──────────────────────────────────────────────────────────

function xmlVal(text: string, tag: string): string | null {
  const m = text.match(new RegExp(`<${tag}[^>]*>([^<]+)<\\/${tag}>`, "i"));
  return m ? m[1].trim() : null;
}

function xmlBlocks(text: string, tag: string): string[] {
  const re = new RegExp(`<${tag}[\\s\\S]*?<\\/${tag}>`, "gi");
  return [...text.matchAll(re)].map((m) => m[0]);
}

// ── HTTP client: solo https:// + Digest Auth (acepta self-signed certs) ─────
// La contraseña nunca viaja en el request: un desafío Basic se rechaza.

interface RawResponse {
  status: number;
  wwwAuth: string;
  body: string;
}

const md5 = (s: string): string => crypto.createHash("md5").update(s).digest("hex");

let digestNc = 0;

function buildDigestHeader(
  method: string, uri: string, user: string, pass: string, wwwAuth: string
): string {
  const p: Record<string, string> = {};
  wwwAuth.replace(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g, (_m, k: string, v1?: string, v2?: string) => {
    p[k.toLowerCase()] = (v1 ?? v2 ?? "").trim();
    return "";
  });
  const realm  = p["realm"] || "";
  const nonce  = p["nonce"] || "";
  const qop    = p["qop"] ? "auth" : "";
  const opaque = p["opaque"] || "";
  const cnonce = crypto.randomBytes(8).toString("hex");
  const nc     = (++digestNc).toString(16).padStart(8, "0");
  const ha1 = md5(`${user}:${realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop
    ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `Digest username="${user}"`, `realm="${realm}"`, `nonce="${nonce}"`,
    `uri="${uri}"`, "algorithm=MD5", `response="${response}"`,
  ];
  if (qop)    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (opaque) parts.push(`opaque="${opaque}"`);
  return parts.join(", ");
}

function sendOnce(
  parsed: URL, authorization: string | null, timeoutMs: number
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { Accept: "application/xml, text/xml, */*" };
    if (authorization) headers.Authorization = authorization;
    const req = https.request({
      hostname: parsed.hostname,
      port:     parsed.port || "443",
      path:     parsed.pathname + parsed.search,
      method:   "GET",
      headers,
      agent:    new https.Agent({ rejectUnauthorized: false }),
      timeout:  timeoutMs,
    }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => { data += c.toString(); });
      res.on("end", () => {
        const auth = res.headers["www-authenticate"];
        resolve({
          status:  res.statusCode ?? 0,
          wwwAuth: Array.isArray(auth) ? auth.join(", ") : (auth ?? ""),
          body:    data,
        });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("NVR timeout")); });
    req.end();
  });
}

async function makeRequest(
  url: string, user: string, pass: string, timeoutMs = 8000
): Promise<string> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error("La URL del NVR debe usar https://");
  }
  let res = await sendOnce(parsed, null, timeoutMs);
  if (res.status === 401 && res.wwwAuth.toLowerCase().startsWith("digest")) {
    const uri = parsed.pathname + parsed.search;
    res = await sendOnce(parsed, buildDigestHeader("GET", uri, user, pass, res.wwwAuth), timeoutMs);
  }
  if (res.status >= 300) throw new Error(`NVR HTTP ${res.status}`);
  return res.body;
}

// ── Hikvision ISAPI ─────────────────────────────────────────────────────────

async function hikHdd(base: string, user: string, pass: string): Promise<NvrHdd[]> {
  const xml   = await makeRequest(`${base}/ISAPI/System/storage/hdd`, user, pass);
  const blocks = xmlBlocks(xml, "hdd");
  const parse  = (b: string): NvrHdd => ({
    id:         xmlVal(b, "id")        || "1",
    status:     xmlVal(b, "status")    || "unknown",
    capacityMB: parseInt(xmlVal(b, "capacity")  || "0", 10),
    freeMB:     parseInt(xmlVal(b, "freeSpace") || "0", 10),
  });
  return blocks.length ? blocks.map(parse) : [parse(xml)];
}

async function hikChannel(
  base: string, user: string, pass: string, ch: number
): Promise<NvrChannel> {
  let online = false;
  let videoStatus = "unknown";
  try {
    const xml   = await makeRequest(`${base}/ISAPI/System/Video/inputs/channels/${ch}/status`, user, pass);
    videoStatus = xmlVal(xml, "videoInputStatus") || "unknown";
    online      = videoStatus === "ok";
  } catch { /* channel may not exist */ }

  let recordMode  = "unknown";
  let recording   = false;
  if (online) {
    try {
      const xml    = await makeRequest(`${base}/ISAPI/ContentMgmt/record/tracks`, user, pass);
      const blocks = xmlBlocks(xml, "Track");
      const track  = blocks.find((b) => {
        const tId = parseInt(xmlVal(b, "id") || "0", 10);
        const tCh = parseInt(xmlVal(b, "Channel") || xmlVal(b, "channel") || "0", 10);
        return tId === ch * 100 + 1 || tCh === ch;
      });
      if (track) {
        recordMode = xmlVal(track, "DefaultRecordingMode") || xmlVal(track, "recordingMode") || "unknown";
        recording  = recordMode === "always";
      }
    } catch { /* tracks API optional */ }
  }

  return { id: ch, videoStatus, recordMode, recording, online };
}

// ── Dahua CGI ───────────────────────────────────────────────────────────────

function dahuaParse(text: string): Record<string, string> {
  const obj: Record<string, string> = {};
  text.split(/[\r\n]+/).forEach((line) => {
    const eq = line.indexOf("=");
    if (eq > 0) obj[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  });
  return obj;
}

async function dahuaHdd(base: string, user: string, pass: string): Promise<NvrHdd[]> {
  const text  = await makeRequest(`${base}/cgi-bin/storageManager.cgi?action=getDeviceAllStorageInfo`, user, pass);
  const props = dahuaParse(text);
  const hdds: NvrHdd[] = [];
  for (let i = 0; ; i++) {
    const st = props[`hdd.${i}.Status`];
    if (!st) break;
    hdds.push({
      id:         String(i + 1),
      status:     st.toLowerCase() === "normal" ? "ok" : st.toLowerCase(),
      capacityMB: parseInt(props[`hdd.${i}.TotalSpace`] || "0", 10),
      freeMB:     parseInt(props[`hdd.${i}.FreeSpace`]  || "0", 10),
    });
  }
  return hdds.length ? hdds : [{ id: "1", status: "unknown", capacityMB: 0, freeMB: 0 }];
}

async function dahuaChannel(
  base: string, user: string, pass: string, ch: number
): Promise<NvrChannel> {
  let online = false;
  let videoStatus = "unknown";
  try {
    const text  = await makeRequest(`${base}/cgi-bin/devVideoInput.cgi?action=getStatus&channel=${ch}`, user, pass);
    const props = dahuaParse(text);
    const s     = (props[`videoInput.${ch - 1}.Status`] || "").toLowerCase();
    videoStatus = s || "unknown";
    online      = s === "normal" || s === "ok";
  } catch {
    /* canal sin respuesta ISAPI */
  }

  let recording = false;
  if (online) {
    try {
      const text = await makeRequest(`${base}/cgi-bin/recordManager.cgi?action=getRecordPlanInfo&channel=${ch}`, user, pass);
      recording  = text.toLowerCase().includes("enable=true") || text.toLowerCase().includes("always");
    } catch {
      /* plan de grabación no disponible */
    }
  }

  return {
    id: ch, videoStatus,
    recordMode: recording ? "always" : "other",
    recording, online,
  };
}

// ── Entry point ─────────────────────────────────────────────────────────────

export async function getNvrStatus(
  nvrUrl: string,
  nvrUser: string,
  nvrPass: string,
  brand: "hikvision" | "dahua",
  channelIds: number[]
): Promise<NvrStatusResult> {
  const base = nvrUrl.replace(/\/$/, "");

  const [hddsRes, channelsRes] = await Promise.allSettled([
    brand === "dahua" ? dahuaHdd(base, nvrUser, nvrPass) : hikHdd(base, nvrUser, nvrPass),
    Promise.all(channelIds.map((ch) =>
      (brand === "dahua"
        ? dahuaChannel(base, nvrUser, nvrPass, ch)
        : hikChannel(base, nvrUser, nvrPass, ch)
      ).catch((e) => ({
        id: ch, videoStatus: "error", recordMode: "unknown",
        recording: false, online: false, error: (e as Error).message,
      }))
    )),
  ]);

  return {
    brand,
    hdds:         hddsRes.status     === "fulfilled" ? hddsRes.value     : [],
    channels:     channelsRes.status === "fulfilled" ? channelsRes.value : [],
    hddError:     hddsRes.status     === "rejected"  ? (hddsRes.reason as Error).message     : null,
    channelError: channelsRes.status === "rejected"  ? (channelsRes.reason as Error).message : null,
  };
}
