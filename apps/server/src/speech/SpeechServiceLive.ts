import * as Layer from "effect/Layer";

import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";

export const layerLive = SpeechService.layer.pipe(Layer.provide(SpeechModelStore.layer));
