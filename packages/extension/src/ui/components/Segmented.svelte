<script lang="ts" generics="T extends string">
  type Option = { value: T; label: string; disabled?: boolean };

  let {
    options,
    value,
    label,
    fullWidth = false,
    onchange,
  }: {
    options: Option[];
    value: T | null;
    label: string;
    fullWidth?: boolean;
    onchange: (value: T) => void;
  } = $props();

  function keydown(event: KeyboardEvent) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const enabled = options.filter((o) => !o.disabled);
    const index = enabled.findIndex((o) => o.value === value);
    const next = enabled[(index + step + enabled.length) % enabled.length];
    if (next) onchange(next.value);
  }
</script>

<div class="seg" class:is-full={fullWidth} role="radiogroup" aria-label={label} tabindex="-1" onkeydown={keydown}>
  {#each options as option (option.value)}
    <button
      type="button"
      role="radio"
      class="opt"
      class:is-on={option.value === value}
      aria-checked={option.value === value}
      tabindex={option.value === value || (value === null && option === options[0]) ? 0 : -1}
      disabled={option.disabled}
      onclick={() => onchange(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>

<style>
  .seg {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: var(--r-full);
    background: var(--seg-bg);
    max-width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
  }

  .seg.is-full {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
    width: 100%;
    overflow: hidden;
  }

  .seg.is-full .opt {
    width: 100%;
    padding: 0 8px;
  }

  .opt {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: var(--ctl-sm);
    padding: 0 11px;
    border-radius: var(--r-full);
    font-size: var(--fs-meta);
    font-weight: var(--fw-medium);
    color: var(--fg-2);
    text-align: center;
    white-space: nowrap;
    transition: background-color var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }

  .opt:disabled {
    color: var(--fg-3);
    opacity: 0.6;
  }

  .is-on {
    background: var(--seg-thumb);
    color: var(--fg);
    box-shadow: 0 1px 4px -1px rgba(0, 0, 0, 0.18);
  }
</style>
