---
layout: page
sidebar: false
aside: false
title: EMF & WMF Converter
---

<script setup>
import Landing from './.vitepress/theme/components/Landing.vue'
import LiveDemo from './.vitepress/theme/components/LiveDemo.vue'
</script>

<main class="metafiles">
  <Landing />
  <LiveDemo />
  <section id="example" class="example wrap">
    <div>
      <h2>Use it in TypeScript</h2>
      <p>Pass the file bytes to the converter. It detects EMF, embedded EMF+ and WMF from the contents.</p>
      <a href="./usage">See more examples →</a>
    </div>
    <div class="vp-doc">

::: code-group

```ts [SVG]
import { convertMetafileToSvg } from 'emf-converter';

const bytes = await file.arrayBuffer();
const svg = await convertMetafileToSvg(bytes);
```

```ts [PNG]
import { convertMetafileToDataUrl } from 'emf-converter';

const bytes = await file.arrayBuffer();
const png = await convertMetafileToDataUrl(bytes);
```

```ts [JPEG]
import { convertMetafileToJpegDataUrl } from 'emf-converter';

const bytes = await file.arrayBuffer();
const jpeg = await convertMetafileToJpegDataUrl(bytes);
```

```ts [WebP]
import { convertMetafileToWebpDataUrl } from 'emf-converter';

const bytes = await file.arrayBuffer();
const webp = await convertMetafileToWebpDataUrl(bytes);
```

```ts [PDF]
import { convertMetafileToPdf } from 'emf-converter';

const bytes = await file.arrayBuffer();
const pdf = await convertMetafileToPdf(bytes);
```

:::

  </div>
  </section>
</main>
