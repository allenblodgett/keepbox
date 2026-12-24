import nextPlugin from '@next/eslint-plugin-next';
import root from '../../eslint.config.js';

export default [
  ...root,
  {
    plugins: { '@next/next': nextPlugin },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      // User files are private, authenticated and served by our API; Next's
      // image optimiser would proxy and cache them, so plain <img> is right here.
      '@next/next/no-img-element': 'off',
    },
  },
];
