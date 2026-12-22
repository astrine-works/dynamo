import { useEffect, useRef, useState } from 'react';

// one per page: it registers the service worker
const dy = new window.Dynamo();
// dy.frame() adds listeners, so once per iframe (StrictMode runs effects twice)
const frames = new WeakMap();

/** Put `ref` on an <iframe>; `url` follows it, `go` navigates it. */
export function useDynamo() {
	const ref = useRef(null);
	const [frame, setFrame] = useState(null);
	const [url, setUrl] = useState('');

	useEffect(() => {
		let f = frames.get(ref.current);
		if (!f) frames.set(ref.current, (f = dy.frame(ref.current)));
		setFrame(f);
		return f.onnavigate(setUrl);
	}, []);

	const go = async (input) => {
		await dy.ready;
		frame.go(input);
	};

	return { ref, url, go, back: frame?.back, forward: frame?.forward, reload: frame?.reload };
}
