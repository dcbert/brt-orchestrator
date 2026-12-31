<script setup lang="ts">
import Mark from "./Mark.vue";

defineProps<{ id: string; name: string; time?: string }>();
</script>

<template>
  <section :id="id" class="station">
    <span class="sq" aria-hidden="true"><Mark kind="past" /><i class="works"></i><i class="open"></i></span>
    <div class="head">
      <h2 tabindex="-1">{{ name }}</h2>
      <div class="text">
        <slot name="text" />
        <p v-if="time" class="time">{{ time }} seconds</p>
      </div>
    </div>
    <div v-if="$slots.default" class="evidence"><slot /></div>
  </section>
</template>
