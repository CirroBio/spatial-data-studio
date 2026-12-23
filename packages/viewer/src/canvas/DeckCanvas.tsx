import { useEffect, useRef } from 'react';
import DeckGL, { type DeckGLProps } from '@deck.gl/react';
import type { View } from '@deck.gl/core';

type Device = Parameters<NonNullable<DeckGLProps['onDeviceInitialized']>>[0];

/** DeckGL, giving its WebGL context back when it unmounts. deck.gl never destroys the
 * device it makes: luma's listener for a change of screen resolution goes on holding the
 * canvas, and with it the context and everything uploaded to it, and a browser allows a
 * page only so many contexts. Every canvas mounts through this rather than DeckGL. */
export default function DeckCanvas<ViewsT extends View | View[] | null = null>(props: DeckGLProps<ViewsT>) {
  const device = useRef<Device | null>(null);
  useEffect(() => () => {
    const canvasContext = device.current?.canvasContext;
    // React also runs this cleanup without unmounting (StrictMode's double mount, a hot
    // reload), and deck.gl then goes on drawing to the same canvas with the same context.
    if (!canvasContext || canvasContext.htmlCanvas?.isConnected) return;
    canvasContext.destroy();
    device.current?.loseDevice();
  }, []);
  return <DeckGL<ViewsT> {...props} onDeviceInitialized={(d) => { device.current = d; props.onDeviceInitialized?.(d); }} />;
}
