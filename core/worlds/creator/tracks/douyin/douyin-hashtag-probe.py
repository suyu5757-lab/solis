#!/usr/bin/env python3
"""
Read-only Douyin Creator Center hashtag view-count probe (`douyin-hashtag-probe.py`).

Uses an existing authenticated `sau` storage_state cookie (`douyin_creator.json`) to intercept
Douyin Creator Center's official `#topic` autocomplete endpoint:
  https://creator.douyin.com/aweme/v1/search/challengesug/

Hard safety invariants:
- Strictly read-only: NEVER clicks Publish or Save Draft.
- Always closes the browser in `finally`.
- Never prints cookies, msToken, a_bogus, or request headers to stdout/stderr.
- Outputs a single clean JSON object to stdout.
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Read-only Douyin Creator Center hashtag view-count probe")
    parser.add_argument("--cookie", required=True, help="Path to sau douyin storage_state JSON")
    parser.add_argument("--image", required=True, help="Path to a local sample image to unlock the caption editor")
    parser.add_argument("--keywords", required=True, help="Comma-separated hashtag seed keywords (max 12)")
    return parser.parse_args()


async def probe_keywords(cookie_path: str, image_path: str, keywords: list[str]) -> dict:
    from patchright.async_api import async_playwright

    if not Path(cookie_path).is_file():
        return {"ok": False, "error": "douyin cookie file not found"}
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
                url = resp.url
                if "creator.douyin.com" in url and "challengesug" in url:
                    try:
                        data = await resp.json()
                        if isinstance(data, dict):
                            hits.append(data)
                    except Exception:
                        pass

            page.on("response", on_response)
            await page.goto(
                "https://creator.douyin.com/creator-micro/content/upload",
                wait_until="domcontentloaded",
                timeout=25000,
            )
            await page.wait_for_timeout(1800)

            if "login" in page.url.lower():
                return {"ok": False, "error": "douyin session expired or not logged in"}

            img_tab = page.get_by_text("发布图文", exact=True)
            if await img_tab.count() > 0:
                await img_tab.click()
                await page.wait_for_timeout(1000)

            file_input = page.locator("div[class^='container'] input[accept*='image']").first
            await file_input.set_input_files(image_path)
            await page.wait_for_url("**/creator-micro/content/post/image**", timeout=25000)

            editor = page.locator('div.zone-container[contenteditable="true"]').first
            await editor.wait_for(state="visible", timeout=20000)
            await page.wait_for_timeout(600)

            results = []
            for kw in cleaned:
                hits.clear()
                await editor.click()
                await page.keyboard.press("Meta+KeyA")
                await page.keyboard.press("Backspace")
                await page.keyboard.type("#" + kw, delay=30)
                await page.wait_for_timeout(950)

                seen_names: set[str] = set()
                suggestions = []
                # Bare `#` fires a default "热点*" list before `#<kw>` finishes typing; prefer later hits when multiple arrive.
                ordered_hits = list(reversed(hits))
                for payload in ordered_hits:
                    raw_list = payload.get("sug_list") or payload.get("challenge_list") or []
                    if not isinstance(raw_list, list):
                        continue
                    first_info = raw_list[0].get("challenge_info") if raw_list and isinstance(raw_list[0], dict) and isinstance(raw_list[0].get("challenge_info"), dict) else (raw_list[0] if raw_list and isinstance(raw_list[0], dict) else {})
                    first_name = str(first_info.get("cha_name") or first_info.get("name") or "").strip().lstrip("#")
                    if first_name == "热点" and "热点" not in kw:
                        continue
                    for item in raw_list[:6]:
                        if not isinstance(item, dict):
                            continue
                        info = item.get("challenge_info") if isinstance(item.get("challenge_info"), dict) else item
                        name = str(info.get("cha_name") or info.get("name") or "").strip().lstrip("#")
                        views = info.get("view_count") or info.get("play_count") or 0
                        if name and name not in seen_names and isinstance(views, (int, float)) and views > 0:
                            seen_names.add(name)
                            suggestions.append({"name": name, "viewCount": int(views)})
                results.append({"keyword": kw, "suggestions": suggestions})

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
