import { ShaderSystem } from 'pixi.js';
import { install } from '@pixi/unsafe-eval';

// Static uniform synchronization preserves the figure frame's ban on JavaScript eval.
install({ ShaderSystem });
export { BaseTexture, Container, Graphics, Rectangle, Renderer, Sprite, Texture } from 'pixi.js';
