import { defineConfig, type Options } from 'tsup';
import { browserConfig } from './tsup.browser.config';

export default defineConfig((options) => {
	const nodeConfig: Options = {
	entry: ['src/index.ts'],
	format: ['esm', 'cjs'],
	dts: true,
	splitting: true,
	sourcemap: false,
	clean: !options.watch,
	treeshake: true,
	minify: !options.watch,
	platform: 'neutral',
	// Whitespace minification drops comments, including the bundler directives on
	// the optional canvas import; put them back so consumer bundlers keep it external.
	plugins: [{
		name: 'restore-canvas-import-directives',
		renderChunk(code) {
			const restored = code.replace(/import\((['"])@napi-rs\/canvas\1\)/g,
				'import(/* webpackIgnore: true */ /* @vite-ignore */ $1@napi-rs/canvas$1)');
			return restored === code ? undefined : { code: restored };
		},
	}],
	esbuildOptions(options) {
		options.chunkNames = 'node-chunks/[name]-[hash]';
	},
	// Optional peer dependency, only ever reached via a dynamic import() at
	// runtime in plain Node.js. Keep it external so consumers who never hit
	// that path aren't forced to bundle or install it.
	external: ['@napi-rs/canvas'],
	noExternal: ['jpeg-js', 'gifuct-js', 'js-binary-schema-parser', 'utif', 'pako'],
	};
	return options.watch ? [nodeConfig, browserConfig] : nodeConfig;
});
