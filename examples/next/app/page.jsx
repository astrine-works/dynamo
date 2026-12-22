'use client';
import Script from 'next/script';
import { useRef, useState } from 'react';

export default function Browser() {
	const iframe = useRef(null);
	const proxy = useRef(null);
	const [input, setInput] = useState('');

	// onReady also runs when this page is mounted again
	const start = () => {
		const dy = new window.Dynamo();
		const frame = dy.frame(iframe.current);
		frame.onnavigate(setInput);
		proxy.current = { dy, frame };
	};

	const submit = async (e) => {
		e.preventDefault();
		if (!proxy.current) return;
		await proxy.current.dy.ready;
		proxy.current.frame.go(input);
	};

	return (
		<main style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
			<Script src="/dynamo/host.js" onReady={start} />
			<form onSubmit={submit} style={{ display: 'flex', padding: 6 }}>
				<input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Search or enter a URL" style={{ flex: 1 }} />
			</form>
			<iframe ref={iframe} title="proxied page" style={{ flex: 1, border: 0 }} />
		</main>
	);
}
