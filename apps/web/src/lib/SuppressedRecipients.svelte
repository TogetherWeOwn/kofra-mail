<script lang="ts">
  import type { RecipientStatus } from '@riaklo/mail-contract';

  let { recipients }: { recipients: RecipientStatus[] } = $props();
  const suppressed = $derived(recipients.filter(({ state }) => state === 'suppressed').map(({ email }) => email));
</script>

{#if suppressed.length}
  <p class="notice warning">Delivery was blocked for {suppressed.join(', ')}. Check {suppressed.length === 1 ? 'this address' : 'these addresses'} before sending again.</p>
{/if}
