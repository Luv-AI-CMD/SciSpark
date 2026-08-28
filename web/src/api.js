import * as pdfjsLib from "pdfjs-dist";
import pdfjsWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

const API_URL = import.meta.env.VITE_API_URL;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 429/5xx are transient - Lambda throttling or Gemini being momentarily
// overloaded ("high demand, try again later") - so a couple of retries
// with backoff clears most of them without the caller noticing. Other
// statuses (400/403/404) are the request itself being wrong and retrying
// won't help.
const RETRY_DELAYS_MS = [2000, 5000];

// onRetry(attempt, of) fires right before each retry sleep, so a caller
// mid-import can show "retrying" instead of looking frozen for the ~90s a
// full retry sequence can take against an overloaded model.
export async function call(action, args = {}, pin, onRetry) {
  if (!API_URL) {
    throw new Error("No API URL configured. Add VITE_API_URL to web/.env and restart.");
  }

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(API_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, pin, ...args }),
      });
    } catch {
      throw new Error("Could not reach the server. Check your connection and the API URL.");
    }

    if (!res.ok && (res.status === 429 || res.status >= 500) && attempt < RETRY_DELAYS_MS.length) {
      onRetry?.(attempt + 1, RETRY_DELAYS_MS.length + 1);
      await sleep(RETRY_DELAYS_MS[attempt]);
      continue;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
    if (data?.error) throw new Error(data.error);
    return data;
  }
}

// Reads a file into the shape the Lambda expects. Word and PowerPoint
// files aren't readable by the model, so they're rejected here with a
// message rather than failing later.
export function readFile(file) {
  return new Promise((resolve, reject) => {
    const name = file.name;
    const lower = name.toLowerCase();

    if (/\.(docx?|pptx?|pages|key|odt)$/.test(lower)) {
      reject(new Error(`${name} can't be read directly. Export it to PDF and upload that.`));
      return;
    }

    // Base64 inflates a file by about a third, and the Lambda URL accepts
    // 6 MB per request. Splitting by chapter also produces better outlines.
    const MAX_BYTES = 4 * 1024 * 1024;
    if (file.size > MAX_BYTES) {
      reject(
        new Error(
          `${name} is ${(file.size / 1048576).toFixed(1)} MB — the limit is 4 MB. Split it into chapters and upload those separately.`
        )
      );
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${name}.`));

    if (file.type.startsWith("text/") || /\.(txt|md|csv|tsv)$/.test(lower)) {
      reader.onload = () => resolve({ kind: "text", name, data: reader.result });
      reader.readAsText(file);
      return;
    }

    if (file.type === "application/pdf" || lower.endsWith(".pdf")) {
      reader.onload = () => resolve({ kind: "pdf", name, data: reader.result.split(",")[1] });
      reader.readAsDataURL(file);
      return;
    }

    if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      reader.onload = () =>
        resolve({ kind: "image", name, mediaType: file.type, data: reader.result.split(",")[1] });
      reader.readAsDataURL(file);
      return;
    }

    reject(new Error(`${name} isn't a supported type. Use PDF, PNG, JPG, or plain text.`));
  });
}

// Cheaper alternative to sending a PDF as inline vision data: extract its
// text client-side and send that instead. Costs far fewer tokens, but loses
// anything that's only conveyed visually (a color/bold-only answer marking,
// or a diagram with no surrounding text) - the exam import prompt adjusts
// its instructions when it receives text instead of PDF bytes.
export async function extractPdfText(file) {
  const buffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((item) => item.str).join(" "));
  }
  const text = pages.join("\n\n").trim();
  if (text.length < 20) {
    throw new Error(`${file.name} has no extractable text - it may be a scan. Use Full PDF mode instead.`);
  }
  return { kind: "text", name: file.name, data: text };
}

// Downscales a manually-attached image (a circuit diagram, Punnett square,
// anatomy photo, etc.) to a longest side of 800px before it's sent, so the
// stored DynamoDB item stays well under the 400KB item cap.
export function readImageForAttach(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      reject(new Error(`${file.name} isn't a supported image type. Use PNG, JPG, GIF, or WEBP.`));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Could not read ${file.name}.`));
    };
    img.onload = () => {
      const scale = Math.min(1, 800 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
      resolve({ mediaType: "image/jpeg", data: dataUrl.split(",")[1] });
    };
    img.src = url;
  });
}
