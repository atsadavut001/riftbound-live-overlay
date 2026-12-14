import { NextRequest, NextResponse } from "next/server";
import { fetchAllTcgcsvPrices, fetchUsdToThbRate } from "@/lib/tcgplayer";

export async function GET(req: NextRequest) {
  try {
    const idsParam = new URL(req.url).searchParams.get("ids");
    const [allPrices, fx] = await Promise.all([
      fetchAllTcgcsvPrices(),
      fetchUsdToThbRate(),
    ]);

    if (idsParam) {
      const wanted = idsParam
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));
      const filtered: typeof allPrices = {};
      for (const id of wanted) {
        if (allPrices[id]) filtered[id] = allPrices[id];
      }
      return NextResponse.json({
        prices: filtered,
        usdToThb: fx.rate,
        fxFallback: fx.isFallback,
        source: "tcgcsv",
      });
    }

    return NextResponse.json({
      prices: allPrices,
      usdToThb: fx.rate,
      fxFallback: fx.isFallback,
      source: "tcgcsv",
    });
  } catch (error) {
    console.error("TCGplayer Bulk Price API Error:", error);
    return NextResponse.json(
      { error: "Failed to fetch global market prices" },
      { status: 500 }
    );
  }
}
