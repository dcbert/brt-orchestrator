<script setup lang="ts">
import { useData } from "vitepress";
import { onMounted, ref, useId, watch } from "vue";

const props = defineProps<{ code: string }>();
const { isDark } = useData();
const source = decodeURIComponent(props.code);
const id = `mermaid-${useId()}`;
const svg = ref("");

async function draw() {
  const dark = isDark.value;
  const { default: mermaid } = await import("mermaid");
  // Mermaid sizes a box by its text, so the font must be there first.
  await document.fonts.ready;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    themeVariables: {
      darkMode: dark,
      background: dark ? "#131a48" : "#ffffff",
      primaryColor: dark ? "#1e2760" : "#edf0fa",
      primaryTextColor: dark ? "#e6e9fa" : "#1b2147",
      primaryBorderColor: dark ? "#8390d2" : "#6e78a8",
      lineColor: dark ? "#a9b2de" : "#535c86",
      clusterBkg: dark ? "#181f55" : "#f6f8fd",
      clusterBorder: dark ? "#2a3470" : "#d5dbee",
    },
    fontFamily: "Figtree Variable, ui-sans-serif, system-ui, sans-serif",
    flowchart: { useMaxWidth: false },
  });
  const drawn = await mermaid.render(id, source);
  if (dark === isDark.value) svg.value = drawn.svg;
}

onMounted(draw);
watch(isDark, draw);
</script>

<template>
  <div v-if="svg" class="mermaid" tabindex="0" role="region" aria-label="Diagram" v-html="svg" />
  <pre v-else class="mermaid-source"><code>{{ source }}</code></pre>
</template>
