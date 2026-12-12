/// <reference types="vite/client" />
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import './theme.css';

export default {
	extends: DefaultTheme,
} satisfies Theme;
