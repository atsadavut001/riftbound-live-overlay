export interface TcgplayerPrintingPrice {
  marketPrice: number | null;
  listedMedianPrice: number | null;
  lowPrice?: number | null;
  midPrice?: number | null;
}

export interface TcgplayerPriceSummary {
  productId: string;
  price: string | null;
  foilPrice: string | null;
  normal: TcgplayerPrintingPrice | null;
  foil: TcgplayerPrintingPrice | null;
  currency: "USD";
  source: "tcgplayer" | "tcgcsv";
  productUrl: string;
}

const TCGPLAYER_CATEGORY_RIFTBOUND = 89;
const TCGCSV_BASE = `https://tcgcsv.com/tcgplayer/${TCGPLAYER_CATEGORY_RIFTBOUND}`;
const TCGCSV_HEADERS = {
  "User-Agent": "riftbound-live-overlay/1.0",
  Accept: "application/json",
};

export function tcgplayerProductUrl(productId: string): string {
  return `https://www.tcgplayer.com/product/${encodeURIComponent(productId)}`;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pickPrimaryPrice(p: TcgplayerPrintingPrice | null): number | null {
  if (!p) return null;
  return p.marketPrice ?? p.listedMedianPrice ?? p.midPrice ?? p.lowPrice ?? null;
}

function formatUsd(v: number | null): string | null {
  return v !== null ? v.toFixed(2) : null;
}

/** ดึงราคาสดรายใบจาก TCGplayer pricepoints API (cache 1 ชม.) */
export async function fetchTcgplayerPricePoints(
  productId: string
): Promise<TcgplayerPriceSummary | null> {
  const res = await fetch(
    `https://mpapi.tcgplayer.com/v2/product/${encodeURIComponent(productId)}/pricepoints`,
    {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json",
      },
      next: { revalidate: 3600 },
    }
  );

  if (!res.ok) return null;
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) return null;

  let normal: TcgplayerPrintingPrice | null = null;
  let foil: TcgplayerPrintingPrice | null = null;

  for (const row of rows) {
    const entry: TcgplayerPrintingPrice = {
      marketPrice: toNum(row?.marketPrice),
      listedMedianPrice: toNum(row?.listedMedianPrice),
    };
    const printing = String(row?.printingType || "").toLowerCase();
    if (printing === "normal") normal = entry;
    else if (printing === "foil") foil = entry;
  }

  const normalNum = pickPrimaryPrice(normal);
  const foilNum = pickPrimaryPrice(foil);
  const mainNum = normalNum ?? foilNum;

  return {
    productId,
    price: formatUsd(mainNum),
    foilPrice: formatUsd(foilNum),
    normal,
    foil,
    currency: "USD",
    source: "tcgplayer",
    productUrl: tcgplayerProductUrl(productId),
  };
}

/** ดึงราคาทั้งหมดของ Riftbound จาก TCGCSV (cache 1 ชม. ต่อ group) */
export async function fetchAllTcgcsvPrices(): Promise<
  Record<string, TcgplayerPriceSummary>
> {
  const gRes = await fetch(`${TCGCSV_BASE}/groups`, {
    headers: TCGCSV_HEADERS,
    next: { revalidate: 3600 },
  });
  if (!gRes.ok) {
    throw new Error(`TCGCSV groups HTTP ${gRes.status}`);
  }
  const gJson = await gRes.json();
  const groupIds: number[] = (gJson?.results || [])
    .map((g: { groupId?: number }) => g.groupId)
    .filter((id: unknown): id is number => typeof id === "number");

  const map: Record<
    string,
    { normal: TcgplayerPrintingPrice | null; foil: TcgplayerPrintingPrice | null }
  > = {};

  let idx = 0;
  const concurrency = 4;
  const worker = async () => {
    while (idx < groupIds.length) {
      const gid = groupIds[idx++];
      try {
        const pRes = await fetch(`${TCGCSV_BASE}/${gid}/prices`, {
          headers: TCGCSV_HEADERS,
          next: { revalidate: 3600 },
        });
        if (!pRes.ok) continue;
        const pJson = await pRes.json();
        for (const row of pJson?.results || []) {
          const pid = String(row?.productId || "");
          if (!pid) continue;
          if (!map[pid]) map[pid] = { normal: null, foil: null };
          const entry: TcgplayerPrintingPrice = {
            marketPrice: toNum(row?.marketPrice),
            listedMedianPrice: toNum(row?.midPrice),
            lowPrice: toNum(row?.lowPrice),
            midPrice: toNum(row?.midPrice),
          };
          const subType = String(row?.subTypeName || "").toLowerCase();
          if (subType === "normal") map[pid].normal = entry;
          else if (subType === "foil") map[pid].foil = entry;
        }
      } catch {
        // ข้าม group ที่ดึงพลาดชั่วคราวเพื่อให้ group อื่นยังทำงานต่อได้
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));

  const out: Record<string, TcgplayerPriceSummary> = {};
  for (const [pid, { normal, foil }] of Object.entries(map)) {
    const normalNum = pickPrimaryPrice(normal);
    const foilNum = pickPrimaryPrice(foil);
    const mainNum = normalNum ?? foilNum;
    out[pid] = {
      productId: pid,
      price: formatUsd(mainNum),
      foilPrice: formatUsd(foilNum),
      normal,
      foil,
      currency: "USD",
      source: "tcgcsv",
      productUrl: tcgplayerProductUrl(pid),
    };
  }
  return out;
}

/** ดึงเรต USD -> THB (cache 1 ชม.) พร้อม fallback */
export async function fetchUsdToThbRate(): Promise<{
  rate: number;
  isFallback: boolean;
}> {
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/USD", {
      next: { revalidate: 3600 },
    });
    if (res.ok) {
      const json = await res.json();
      const thb = toNum(json?.rates?.THB);
      if (thb && thb > 0) return { rate: thb, isFallback: false };
    }
  } catch {
    // ใช้ fallback ด้านล่าง
  }
  return { rate: 34.0, isFallback: true };
}
