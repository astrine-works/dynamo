import { useEffect, useState } from 'react';
import { useDynamo } from './useDynamo.js';

export default function Browser() {
	const { ref, url, go, back, forward, reload } = useDynamo();
	const [input, setInput] = useState('');
	useEffect(() => setInput(url), [url]);

	const submit = (e) => {
		e.preventDefault();
		go(input);
	};

	return (
		<>
			<form onSubmit={submit}>
				<button type="button" onClick={back}>&larr;</button>
				<button type="button" onClick={forward}>&rarr;</button>
				<button type="button" onClick={reload}>&#x21bb;</button>
				<input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Search or enter a URL" />
			</form>
			<iframe ref={ref} title="proxied page" />
		</>
	);
}
