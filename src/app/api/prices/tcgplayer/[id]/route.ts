import { NextRequest, NextResponse } from "next/server";
import {
  fetchAllTcgcsvPrices,
  fetchTcgplayerPricePoints,
} from "@/lib/tcgplayer";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  if (!id || !/^\d+$/.test(id)) {
    return NextResponse.json(
      { error: "Invalid TCGplayer Product ID" },
      { status: 400 }
    );
  }

  try {
    const live = await fetchTcgplayerPricePoints(id);
    if (live) {
      return NextResponse.json(live);
    }

    // Fallback ไปที่ TCGCSV ถ้า mpapi ไม่มีข้อมูลหรือไม่ตอบกลับ
    const tcgcsv = await fetchAllTcgcsvPrices();
    if (tcgcsv[id]) {
      return NextResponse.json(tcgcsv[id]);
    }

    return NextResponse.json({
      productId: id,
      price: null,
      foilPrice: null,
      normal: null,
      foil: null,
      currency: "USD",
      source: "tcgplayer",
      message: "No price data available",
    });
  } catch (error) {
    console.error("TCGplayer Price API Error:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
