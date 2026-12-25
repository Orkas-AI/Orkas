# Illustrations for copy

Use this reference when the request asks for images, figures or charts in the copy, or when the named platform needs a cover or image cards (for example Xiaohongshu). Images serve the copy you are writing. Standalone image deliverables, such as posters, product hero or detail images, brand visuals, image sets or edits of supplied photos, are production work: return them through the capability handback.

## Choose the source

Start with the image that carries the piece's main claim, usually the source's lead figure, main results table or headline comparison, before mechanism or background images. For each image, work down this order and stop at the first source that fits the placement.

1. **Source figures.** When a supplied or cited source already shows the point (a paper figure, an official diagram, a product screenshot), crop that exact figure with a local script, for example by rendering the PDF page at 3× or higher and cropping to the figure. When choosing figures, inspect candidate pages at 2× or higher so insets and small labels are readable. Do not alter its content, remove its labels or attribution, or crop away a legend the reading depends on. Credit it in the caption: source, figure number and page.
2. **Data charts.** When the source provides numbers without a usable figure, draw the chart locally from the data cited in the copy. The bundled Python has no plotting or imaging packages (no matplotlib or Pillow), so write the chart directly as an SVG file with `write_file`. Deliver the finished chart with the copy via `publish_outputs`. A chart that fits the placement can also serve as the cover. Label units, conditions and the comparator, and cite the data source in the caption. The chart and the copy must show the same values.
3. **Generated images.** Use `generate_image` only for a cover or a conceptual illustration that carries no factual content. Never ask an image model to draw data, charts, diagrams with labels, UI, logos or exact text. If a cover needs an exact title, generate the background without text and set the title over it in an SVG.

## Plan before producing

- Decide the images from the copy: each one must support a specific paragraph or card. Do not add images for decoration alone.
- Size each image to its placement. A Xiaohongshu cover or card is vertical 3:4, for example `size: "1080x1440"`; other platforms follow the format reference or the user's request.
- For Xiaohongshu, image 1 is the cover: the title plus one to three key numbers or the main claim, readable as a thumbnail. Content cards follow in reading order.
- Write every image file into the same output folder as the copy, with names that show their order.

## Spend

`generate_image` uses the configured image provider.

- Make one generation call per planned image. Do not generate speculative variants.
- Regenerate only when the user asks for a different image.
- If generation fails or the configured provider is unavailable, stop generation and deliver the copy with its source figures and locally drawn data charts. Mark each missing generated cover or illustration in the copy and state its placement and a one-line brief.

## Check and deliver

- Open every produced image before delivery. Confirm the crop is complete, text is legible at the target size, CJK text renders correctly, and figures or charts match the numbers in the copy.
- Treat text as legible only when the smallest label stays readable on a phone: about 18 px or larger on a 1080-px-wide card. When a source figure's labels are smaller, crop to the panel that matters and enlarge it, or redraw it in the copy's language from the source values and caption it as redrawn from that figure.
- Place each image next to the text it supports, with a caption that names its source. For multi-image platforms, give the card order.
- In the delivery note, say which images were taken from sources, which were drawn from data and which were generated.
