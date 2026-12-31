<script setup lang="ts">
import { useData, withBase } from "vitepress";

const { frontmatter } = useData();
</script>

<template>
  <a v-if="frontmatter.layout === 'landing'" class="docs-link" :href="withBase('/overview.html')">Documentation</a>
</template>
