<script setup lang="ts">
import { withBase } from "vitepress";

// The files are /landing/<name><-theme><size>.webp. The browser loads only the picture that is shown: the others have
// no box.
defineProps<{ name: string; alt: string; themes?: string[]; sizes: { at: string; size: string; width: number; height: number }[] }>();
</script>

<template>
  <template v-for="theme in themes ?? ['']" :key="theme">
    <img
      v-for="s in sizes"
      :key="s.at"
      :class="[theme, s.at]"
      :src="withBase(`/landing/${name}${theme && `-${theme}`}${s.size}.webp`)"
      :alt="alt"
      :width="s.width"
      :height="s.height"
      loading="lazy"
      decoding="async"
    />
  </template>
</template>
