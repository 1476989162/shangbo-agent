<script setup lang="ts">
defineProps<{
  label: string
  sub?: string
}>()
</script>

<template>
  <div class="setting-row">
    <div v-if="sub" class="row-text">
      <span class="setting-label">{{ label }}</span>
      <span class="row-sub">{{ sub }}</span>
    </div>
    <span v-else class="setting-label">{{ label }}</span>
    <slot />
  </div>
</template>
