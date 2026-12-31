export class RequestGeneration {
  constructor() { this.value = 0; }

  begin() { return ++this.value; }

  invalidate() { ++this.value; }

  /** @param {number} generation */
  isCurrent(generation) { return generation === this.value; }
}
