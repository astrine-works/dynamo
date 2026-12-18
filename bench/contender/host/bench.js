// dynamo as its README sets it up: three lines.
(function () {
	const element = document.getElementById('bench-frame');
	const dy = new Dynamo();
	const frame = dy.frame(element);
	window.__bench = {
		ready: dy.ready,
		frame: element,
		info: { contender: 'dynamo', base: dy.base },
		async go(url) {
			await dy.ready;
			frame.go(url);
		},
	};
})();
