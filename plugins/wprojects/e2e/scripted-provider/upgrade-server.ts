// Only the aged upgrade fixture opts into the public provider-question surface.
// The ordinary qst fixture's declaration and its three probes stay unchanged.
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {PROVIDER,MODEL} from './bridge';
export default function plugin(bb:BbPluginApi) {
  bb.providers.register({id:PROVIDER,displayName:'WProjects scripted lab',icon:'TestTube',composerActions:[],
    maintenance:{health:true,usage:false,installation:false},
    capabilities:{supportsServiceTier:false,supportsNativeUserQuestion:true,fork:'none',supportsManualCompaction:false,supportsThreadArchive:false,supportsThreadRename:false,permissionModes:['full'],reasoningLevels:['low']},
    models:{fallback:[MODEL]}});
}
