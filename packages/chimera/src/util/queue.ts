export class AsyncQueue<T> implements AsyncIterable<T> {
  private queue: Array<T | undefined> = []
  private queueHead = 0
  private resolvers: Array<((value: T) => void) | undefined> = []
  private resolverHead = 0
  private droppedItems = 0

  constructor(
    private readonly options: {
      capacity?: number
      overflow?: "drop-oldest" | "drop-newest"
    } = {},
  ) {}

  private shiftQueue(): T {
    const item = this.queue[this.queueHead] as T
    this.queue[this.queueHead] = undefined
    this.queueHead++
    if (this.queueHead === this.queue.length) {
      this.queue.length = 0
      this.queueHead = 0
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead)
      this.queueHead = 0
    }
    return item
  }

  private shiftResolver(): ((value: T) => void) | undefined {
    if (this.resolverHead >= this.resolvers.length) return undefined
    const resolve = this.resolvers[this.resolverHead]
    this.resolvers[this.resolverHead] = undefined
    this.resolverHead++
    if (this.resolverHead === this.resolvers.length) {
      this.resolvers.length = 0
      this.resolverHead = 0
    } else if (this.resolverHead >= 64 && this.resolverHead * 2 >= this.resolvers.length) {
      this.resolvers = this.resolvers.slice(this.resolverHead)
      this.resolverHead = 0
    }
    return resolve
  }

  push(item: T, options: { force?: boolean } = {}) {
    const resolve = this.shiftResolver()
    if (resolve) {
      resolve(item)
      return true
    }

    const capacity = this.options.capacity
    if (capacity !== undefined && capacity > 0 && this.queue.length - this.queueHead >= capacity) {
      if (!options.force && this.options.overflow === "drop-newest") {
        this.droppedItems++
        return false
      }
      this.shiftQueue()
      this.droppedItems++
    }
    this.queue.push(item)
    return true
  }

  async next(): Promise<T> {
    if (this.queue.length > this.queueHead) return this.shiftQueue()
    return new Promise((resolve) => this.resolvers.push(resolve))
  }

  get dropped() {
    return this.droppedItems
  }

  async *[Symbol.asyncIterator]() {
    while (true) yield await this.next()
  }
}

export async function work<T>(concurrency: number, items: T[], fn: (item: T) => Promise<void>) {
  const pending = [...items]
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const item = pending.pop()
        if (item === undefined) return
        await fn(item)
      }
    }),
  )
}
