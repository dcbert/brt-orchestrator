<script setup lang="ts">
import Change from "./Change.vue";
import Look from "./Look.vue";
import { cent } from "./run.ts";
import Station from "./Station.vue";
import Tests from "./Tests.vue";

const curly = (text: string) => text.replaceAll("'", "’");
const { decided, file, patch, reviewSaid, seconds, tests, ticket } = cent;
const words = reviewSaid.marked.split(/(?<= )/).map(curly);
</script>

<template>
  <section class="story page">
    <div class="line">
      <div class="rail" aria-hidden="true"><i class="thin"></i><i class="full"></i><span class="tok">.5</span></div>

      <Look />

      <Station id="ticket" name="Ticket">
        <template #text>
          <p>A GitHub issue, a ticket in Jira Cloud, or a task you type, like this one for our sample repo.</p>
        </template>
        <p class="loud">
          <b>{{ ticket.title }}.</b> {{ ticket.before }} <span class="hole hit" role="img" aria-label="Nothing about rounding."></span> {{ ticket.after }}
        </p>
        <p class="small">The open square is ours: the ticket says nothing about half a cent.</p>
      </Station>

      <Station id="prepare" name="Prepare" :time="seconds.prepare">
        <template #text>
          <p>BRT makes a fresh clone and runs your tests before anybody changes a line.</p>
        </template>
      </Station>

      <Station id="build" name="Build" :time="seconds.build">
        <template #text>
          <p>A Claude agent writes the change and its tests. When it meets the hole in the ticket, it fills it.</p>
        </template>
        <Change :file="file" :patch="patch" :decided="decided" />
      </Station>

      <Station id="check" name="Check" :time="seconds.check">
        <template #text>
          <p>Your tests run again, on the change. Code compares before and after, no model.</p>
          <p>All green. But look at the fourth line: the agent tested its own choice.</p>
        </template>
        <Tests :tests="tests" />
      </Station>

      <Station id="review" name="Review" :time="seconds.review">
        <template #text>
          <p>A second session, which can only read, found no blocker. It left this note.</p>
        </template>
        <blockquote class="loud note">
          <p>
            “{{ reviewSaid.before }}
            <mark><span v-for="(word, i) in words" :key="i" class="hit" :data-t="word" :style="{ '--i': i, '--of': words.length }">{{ word }}</span></mark>
            {{ curly(reviewSaid.after) }}”
          </p>
        </blockquote>
      </Station>
    </div>
  </section>
</template>
