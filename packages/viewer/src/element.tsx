// <cirro-spatial-viewer>: CheckpointViewer for a page with no React and no build step.
// Built on its own, with everything it needs inside (vite.element.config.ts).
import { createRef } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import {
  CheckpointViewer, type CheckpointViewerHandle, type CheckpointViewerProps, type DisplayPatch,
} from './CheckpointViewer';

const TAG = 'cirro-spatial-viewer';

// A shadow root keeps the page's own rules for canvases, buttons and the like off the
// viewer. `:host` gives way to any size or font the page sets on the element itself.
const STYLE = `
  :host { display: block; width: 100%; height: 480px; font-family: system-ui, sans-serif; }
  .viewer { width: 100%; height: 100%; }
`;

export class SpatialViewerElement extends HTMLElement {
  static readonly observedAttributes = ['url', 'view'];

  private root: Root | null = null;
  private readonly mount = document.createElement('div');
  private readonly viewer = createRef<CheckpointViewerHandle>();

  constructor() {
    super();
    const style = document.createElement('style');
    style.textContent = STYLE;
    this.mount.className = 'viewer';
    this.attachShadow({ mode: 'open' }).append(style, this.mount);
  }

  connectedCallback(): void {
    this.root = createRoot(this.mount);
    this.render();
  }

  disconnectedCallback(): void {
    this.root?.unmount();
    this.root = null;
  }

  attributeChangedCallback(): void {
    if (this.root) this.render();
  }

  /** See CheckpointViewerHandle.setDisplay. */
  setDisplay(patch: DisplayPatch): void {
    if (!this.viewer.current) {
      throw new Error(`<${TAG}> must be in the page and have a url before setDisplay is called.`);
    }
    this.viewer.current.setDisplay(patch);
  }

  private render(): void {
    const url = this.getAttribute('url');
    const initial = this.getAttribute('display');
    // Synchronous, so setDisplay works as soon as the element is in the page.
    flushSync(() => this.root?.render(url && (
      <CheckpointViewer
        ref={this.viewer}
        url={url}
        view={(this.getAttribute('view') ?? undefined) as CheckpointViewerProps['view']}
        initialDisplay={initial ? JSON.parse(initial) as DisplayPatch : undefined}
        onReady={(opened) => this.dispatchEvent(new CustomEvent('ready', { detail: opened }))}
        onDisplayChange={(display) => this.dispatchEvent(new CustomEvent('display-changed', { detail: display }))}
        onError={(message) => this.dispatchEvent(new CustomEvent('error', { detail: { message } }))}
      />
    )));
  }
}

customElements.define(TAG, SpatialViewerElement);
