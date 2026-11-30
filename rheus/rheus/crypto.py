"""Daftar 100 kripto teratas (kapitalisasi pasar) dari CoinGecko — untuk menu "Kripto Top 100".

Aplikasi mengambil data live langsung dari CoinGecko di HP. File ini (crypto.json di Rheus Cloud)
adalah salinan cadangan: ditampilkan seketika saat menu dibuka, dan dipakai bila CoinGecko
membatasi permintaan dari HP (kode 429) atau HP sedang offline.
"""

from __future__ import annotations

import time

from . import fetch

MARKETS = ("https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc"
           "&per_page=100&page=1&sparkline=true&price_change_percentage=1h,24h,7d")
RATE = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd,idr&include_24hr_change=true&include_24hr_vol=true"
SPARK_POINTS = 42  # grafik 7 hari: 1 titik per 4 jam (cukup untuk grafik mini, file tetap kecil)


def _num(x):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if v == v and v not in (float("inf"), float("-inf")) else None


def downsample(series, n: int = SPARK_POINTS) -> list[float]:
    pts = [v for v in (_num(x) for x in (series or [])) if v is not None]
    if len(pts) <= n:
        return pts
    step = (len(pts) - 1) / (n - 1)
    return [pts[round(i * step)] for i in range(n)]


def coin(c: dict) -> dict:
    """Satu koin dalam format ringkas yang sama dengan yang dipakai aplikasi."""
    return {
        "id": c.get("id"), "sym": str(c.get("symbol") or "").upper(), "name": c.get("name"), "img": c.get("image"),
        "rank": c.get("market_cap_rank"), "price": _num(c.get("current_price")), "mcap": _num(c.get("market_cap")),
        "vol": _num(c.get("total_volume")), "high": _num(c.get("high_24h")), "low": _num(c.get("low_24h")),
        "ch1h": _num(c.get("price_change_percentage_1h_in_currency")),
        "ch24h": _num(c.get("price_change_percentage_24h_in_currency", c.get("price_change_percentage_24h"))),
        "ch7d": _num(c.get("price_change_percentage_7d_in_currency")),
        "supply": _num(c.get("circulating_supply")), "maxSupply": _num(c.get("max_supply")),
        "ath": _num(c.get("ath")), "athChg": _num(c.get("ath_change_percentage")), "athDate": c.get("ath_date"),
        "spark": downsample(((c.get("sparkline_in_7d") or {}).get("price"))),
    }


async def top100() -> dict:
    data = await fetch.get_json(MARKETS, ttl=120)
    if not isinstance(data, list) or not data:
        raise RuntimeError("CoinGecko tidak mengembalikan daftar koin.")
    coins = [coin(c) for c in data if c.get("id") and _num(c.get("current_price")) is not None]
    usd_idr = None
    try:
        b = (await fetch.get_json(RATE, ttl=60)).get("bitcoin") or {}
        if b.get("usd") and b.get("idr"):
            usd_idr = b["idr"] / b["usd"]
    except Exception:  # noqa: BLE001
        pass
    return {"updatedAt": time.time(), "source": "CoinGecko", "currency": "usd", "usdIdr": usd_idr, "coins": coins}
