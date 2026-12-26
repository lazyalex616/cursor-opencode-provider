interface Plugin2 {
  readonly id: string
  setup(ctx: unknown): Promise<(() => void) | undefined>
}

declare const panel: Plugin2
export default panel
