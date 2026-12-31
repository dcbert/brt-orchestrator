<script setup lang="ts">
import { marks } from "./marks.ts";

defineProps<{ kind: keyof typeof marks; view?: string }>();
</script>

<template>
  <svg :viewBox="view ?? '0 0 16 16'" aria-hidden="true" focusable="false" v-html="marks[kind]" />
</template>
