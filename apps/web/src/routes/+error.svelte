<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head>
  <title>{page.status} · Mail</title>
</svelte:head>

<main>
  <h1>{page.error?.message ?? 'Request failed'}</h1>
  {#if page.error?.requestId}
    <p>Request ID <code>{page.error.requestId}</code></p>
  {/if}
</main>
