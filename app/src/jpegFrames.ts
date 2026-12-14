// Keep only the most recent waiting frame. Independent JPEGs can be skipped
// without breaking frames that arrive later.
export class LatestJpegFrames {
  private pending: Blob | null = null;
  private cancelDecode: (() => void) | null = null;
  private closed = false;

  constructor(private readonly draw: (image: HTMLImageElement) => void) {}

  push(data: ArrayBuffer | Blob) {
    if (this.closed) return;
    if (data instanceof ArrayBuffer) {
      const header = new Uint8Array(data, 0, Math.min(data.byteLength, 2));
      if (header[0] !== 0xff || header[1] !== 0xd8) return;
    }
    this.pending = data instanceof Blob ? data : new Blob([data], { type: 'image/jpeg' });
    this.decodeNext();
  }

  private decodeNext() {
    if (this.closed || this.cancelDecode || !this.pending) return;
    const image = new Image();
    const url = URL.createObjectURL(this.pending);
    this.pending = null;

    function release() {
      window.clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
      URL.revokeObjectURL(url);
    }
    const finish = (success: boolean) => {
      try {
        if (success && !this.closed) this.draw(image);
      } finally {
        release();
        this.cancelDecode = null;
        this.decodeNext();
      }
    };
    const timeout = window.setTimeout(() => finish(false), 2500);
    this.cancelDecode = release;
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  }

  close() {
    this.closed = true;
    this.pending = null;
    this.cancelDecode?.();
    this.cancelDecode = null;
  }
}
