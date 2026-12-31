<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import Bar from "./Bar.vue";
import End from "./End.vue";
import Hero from "./Hero.vue";
import Reviewer from "./Reviewer.vue";
import Stand from "./Stand.vue";
import Stopped from "./Stopped.vue";
import Story from "./Story.vue";
import You from "./You.vue";

const choice = ref<112 | 113>();
const flying = ref(false);
const step = ref("rounding");
// The buttons of the first screen have left the window at its top.
const past = ref(false);
// The bar takes the ground of the part that is under it.
const ground = ref("");
const watchers: IntersectionObserver[] = [];

onMounted(() => {
  const watch = (parts: string, see: (entry: IntersectionObserverEntry) => void, rootMargin: string) => {
    const watcher = new IntersectionObserver((entries) => entries.forEach(see), { rootMargin });
    for (const part of document.querySelectorAll(parts)) watcher.observe(part);
    watchers.push(watcher);
  };
  // The watched area has no end below, so a jump over the buttons counts too.
  watch(".ld .go", (e) => (past.value = !e.isIntersecting), "0px 0px 1000000px");
  const name = (e: Element) => (e.id === "you" ? "yellow" : "night");
  watch(
    ".ld .you, .ld .stopped",
    (e) => {
      if (e.isIntersecting) ground.value = name(e.target);
      else if (ground.value === name(e.target)) ground.value = "";
    },
    "-26px 0px -90% 0px",
  );
});
onBeforeUnmount(() => watchers.forEach((w) => w.disconnect()));
</script>

<template>
  <main class="landing" :class="{ chosen: choice, flying, settled: step === 'approved' }">
    <div>
      <Bar :class="[ground, { shown: past }]" />
      <Hero v-model:choice="choice" v-model:flying="flying" />
      <Story />
      <You v-model:step="step" :choice="choice" />
      <Stopped />
      <Reviewer />
      <Stand />
      <Content class="words" />
    </div>
    <End />
  </main>
</template>
