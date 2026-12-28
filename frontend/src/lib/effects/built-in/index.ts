/**
 * The moving backgrounds that come with Wabi. Importing this puts them in the registry; the
 * background itself and the page where one is picked both do, so neither depends on the other.
 */
import { browser } from '$app/environment';
import { effectsRegistry } from '../registry';
import { ConstellationsEffect } from './constellations';
import { SynapseEffect } from './synapse';
import { StarsEffect } from './stars';
import { SakuraEffect } from './sakura';
import { EmbersEffect } from './embers';
import { FirefliesEffect } from './fireflies';
import { CyberpunkGridEffect } from './cyberpunk-grid';
import { StormEffect } from './storm';
import { JokerEffect } from './balatro';
import { SpireEffect } from './spire';
import { WarpEffect } from './warp';
import { MatrixRainEffect } from './matrix';
import { LongcatEffect } from './longcat';
import { ShimmerEffect } from './shimmer';
import { BubblesEffect } from './bubbles';
import { DustEffect } from './dust';
import { LanternsEffect } from './lanterns';
import { FireworksEffect } from './fireworks';

if (browser) {
	for (const Effect of [
		ConstellationsEffect,
		SynapseEffect,
		StarsEffect,
		SakuraEffect,
		EmbersEffect,
		FirefliesEffect,
		CyberpunkGridEffect,
		StormEffect,
		JokerEffect,
		SpireEffect,
		WarpEffect,
		MatrixRainEffect,
		LongcatEffect,
		ShimmerEffect,
		BubblesEffect,
		DustEffect,
		LanternsEffect,
		FireworksEffect
	]) {
		effectsRegistry.register(new Effect());
	}
}
