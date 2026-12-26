# Reproducible Competitor Benchmark Suite

To prove Readwan is objectively best in class rather than self-graded, `bench/competitors/` runs the exact same public stress fixtures and tool-agnostic metrics against containerized reference readers on identical Playwright Chromium & WebKit viewports (`390x844`, `1024x768`, `1440x900`).

## Compared Web Readers
- **Komga** (latest container image)
- **Kavita** (latest container image)
- **Stump** (latest container image)
- **Readest Web** (latest container image)
- **MangaReader** (static local build)

*(Native iOS/Android apps like Panels and Mihon cannot run in Playwright and are evaluated qualitatively alongside physical-device milestone walks.)*

## Tool-Agnostic Headline Metrics
1. **Time to First Page (TTFP):** Navigation click to first visible rendered page (`ms`).
2. **Cumulative Layout Shift (CLS):** Webtoon vertical scroll & chapter boundary layout jump (`0.0` required).
3. **Dark-Mode Chapter-Turn White Flash:** Visible white/unpainted frames across 100 consecutive EPUB chapter turns (`0` required).
4. **Blank Tile Fraction During Scripted Fling:** Share of viewport unpainted during normal-speed continuous Webtoon scroll.
5. **Peak Browser Process Memory:** External RSS sampled across 200-page manga and 50-chapter webtoon endurance runs.
