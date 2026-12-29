#!/usr/bin/env python3
"""
Read-only Xiaohongshu Creator Center topic view-count probe (`xhs-hashtag-probe.py`).

Uses an existing authenticated `sau` storage_state cookie (`xiaohongshu_<account>.json`)
to inspect Xiaohongshu Creator Center's `#topic` autocomplete suggestions (`search/topic`
network response + `#creator-editor-topic-container` DOM fallback).

Hard safety invariants:
- Strictly read-only: NEVER clicks Publish or Save Draft.
- Does NOT inject legacy `stealth.min.js` init scripts (avoids CSP worker violations).
- Always closes the browser in `finally`.
- Never prints cookies, `a1`, `web_session`, `xsec_token`, or headers to stdout/stderr.
- Outputs a single clean JSON object to stdout.
"""
import argparse
import asyncio
import json
import re
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Read-only Xiaohongshu Creator Center topic view-count probe")
    parser.add_argument("--cookie", required=True, help="Path to sau xiaohongshu storage_state JSON")
    parser.add_argument("--image", required=True, help="Path to a local sample image to unlock the note editor")
    parser.add_argument("--keywords", required=True, help="Comma-separated hashtag seed keywords (max 12)")
    return parser.parse_args()


def parse_zh_count(raw: object) -> int:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return max(0, int(raw))
    text = str(raw or "").strip().replace(",", "").replace(" ", "")
    if not text:
        return 0
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(亿|万|千|w|W|k|K)?", text)
    if not m:
        return 0
    num = float(m.group(1))
    unit = (m.group(2) or "").lower()
    if unit == "亿":
        return int(round(num * 100_000_000))
    if unit in ("万", "w"):
        return int(round(num * 10_000))
    if unit in ("千", "k"):
        return int(round(num * 1_000))
    return int(round(num))


def extract_suggestions_from_payload(payload: dict) -> list[dict]:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
    raw_list = (
        data.get("topic_info_list")
        or data.get("topic_list")
        or data.get("items")
        or data.get("list")
        or []
    )
    if not isinstance(raw_list, list):
        return []
    out: list[dict] = []
    for item in raw_list[:8]:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or item.get("topic_name") or "").strip().lstrip("#")
        views = parse_zh_count(
            item.get("view_num")
            or item.get("view_count")
            or item.get("views")
            or item.get("discuss_num")
            or 0
        )
        if name and views > 0:
            out.append({"name": name, "viewCount": views})
    return out


async def extract_suggestions_from_dom(page) -> list[dict]:
    container = page.locator("#creator-editor-topic-container").first
    try:
        if not await container.count() or not await container.is_visible():
            return []
        raw_items = await container.evaluate(
            """(root) => {
                const items = [...root.querySelectorAll('.item, li, [role="option"]')];
                return items.slice(0, 8).map((el) => (el.innerText || el.textContent || '').trim()).filter(Boolean);
            }"""
        )
    except Exception:
        return []

    out: list[dict] = []
    for line in raw_items or []:
        parts = [p.strip() for p in re.split(r"[\n\r\t]+", str(line)) if p.strip()]
        if not parts:
            continue
        name = parts[0].lstrip("#").strip()
        rest = " ".join(parts[1:]) if len(parts) > 1 else ""
        views = parse_zh_count(rest)
        if name and views > 0:
            out.append({"name": name, "viewCount": views})
    return out


async def probe_keywords(cookie_path: str, image_path: str, keywords: list[str]) -> dict:
    from patchright.async_api import async_playwright

    if not Path(cookie_path).is_file():
        return {"ok": False, "error": "xiaohongshu cookie file not found"}
    if not Path(image_path).is_file():
        return {"ok": False, "error": "sample image file not found"}

    cleaned = [k.strip().lstrip("#") for k in keywords if k and k.strip()][:12]
    if not cleaned:
        return {"ok": True, "results": []}

    browser = None
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True)
            context = await browser.new_context(storage_state=cookie_path)
            page = await context.new_page()

            hits: list[dict] = []

            async def on_response(resp) -> None:
                url = resp.url.lower()
                if "xiaohongshu.com" in url and ("search/topic" in url or "topic/search" in url or "web/v1/search/topic" in url):
                    try:
                        data = await resp.json()
                        if isinstance(data, dict):
                            hits.append(data)
                    except Exception:
                        pass

            page.on("response", on_response)
            await page.goto(
                "https://creator.xiaohongshu.com/publish/publish?from=homepage&target=image",
                wait_until="domcontentloaded",
                timeout=25000,
            )
            await page.wait_for_timeout(1800)

            if "/login" in page.url.lower():
                return {"ok": False, "error": "xiaohongshu session expired or not logged in"}

            login_box = page.locator("div[class*='login-box']").first
            if await login_box.count():
                try:
                    if await login_box.is_visible():
                        return {"ok": False, "error": "xiaohongshu session expired or not logged in"}
                except Exception:
                    pass

            upload_input = page.locator('input[type="file"][accept*="image"]').first
            if not await upload_input.count():
                upload_input = page.locator("div[class^='upload-content'] input[class='upload-input']").first
            await upload_input.wait_for(state="attached", timeout=20000)
            await upload_input.set_input_files(image_path)

            title_box = page.locator('input[placeholder*="填写标题"]').first
            await title_box.wait_for(state="visible", timeout=25000)

            editor = page.locator('p[data-placeholder*="输入正文描述"]').first
            if not await editor.count():
                editor = page.locator('div.ql-editor, [contenteditable="true"]').first
            await editor.wait_for(state="visible", timeout=15000)
            await page.wait_for_timeout(600)

            results = []
            for kw in cleaned:
                hits.clear()
                await editor.click()
                await page.keyboard.press("Meta+KeyA")
                await page.keyboard.press("Backspace")
                await page.keyboard.type("#" + kw, delay=30)
                await page.wait_for_timeout(1000)

                seen_names: set[str] = set()
                suggestions: list[dict] = []
                for payload in reversed(hits):
                    for item in extract_suggestions_from_payload(payload):
                        if item["name"] not in seen_names:
                            seen_names.add(item["name"])
                            suggestions.append(item)

                if not suggestions:
                    for item in await extract_suggestions_from_dom(page):
                        if item["name"] not in seen_names:
                            seen_names.add(item["name"])
                            suggestions.append(item)

                results.append({"keyword": kw, "suggestions": suggestions[:8]})

            return {"ok": True, "results": results}
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:240]}
    finally:
        if browser is not None:
            try:
                await browser.close()
            except Exception:
                pass


def main() -> int:
    args = parse_args()
    keywords = [k for k in args.keywords.split(",") if k.strip()]
    payload = asyncio.run(probe_keywords(args.cookie, args.image, keywords))
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
