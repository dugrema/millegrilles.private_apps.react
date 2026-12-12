import '@solana/webcrypto-ed25519-polyfill';

import { cleEntree, encryption, encryptionMgs4, keymaster, multiencoding, random, x25519, certificates } from 'millegrilles.cryptography';
import { gzip, inflate } from 'pako';
import { EncryptionBase64Result, EncryptionBase64WithEncryptedKeysResult, EncryptionResult } from './encryptionUtils';

export type EncryptionOptions = {
    base64?: boolean,
}

export type GeneratedSecretKeyResult = { keyInfo: any, secret: Uint8Array, signature: keymaster.DomainSignature, cle_id: string };

/**
 * V2 secret key registration material (CommandeAjouterCleDomainesV2).
 * `command` is the signed key entry to register with MaitreDesCles
 * (action `ajouterCleDomainesV2`); `cle_id` is the key identifier
 * (= `command.keyId`) stored in collection metadata.
 */
export type GeneratedSecretKeyResultV2 = { secret: Uint8Array, cle_id: string, command: cleEntree.CleEntreeV2 };

export class AppsEncryptionWorker {
    millegrillePublicKey: Uint8Array | null;
    caCertificate: certificates.CertificateWrapper | null;
    encryptionKeys: Array<certificates.CertificateWrapper>;

    constructor() {
        this.millegrillePublicKey = null;
        this.caCertificate = null;
        this.encryptionKeys = [];
    }

    async initialize(caPem: string) {
        let wrapper = new certificates.CertificateWrapper([caPem], caPem);
        if(await wrapper.verify()) {
            let publicKey = wrapper.getPublicKey();
            this.millegrillePublicKey = multiencoding.decodeHex(publicKey);
            this.caCertificate = wrapper;
        }
    }

    async getMillegrillePublicKey() {
        if(!this.millegrillePublicKey) throw new Error('Key not initialized');
        return this.millegrillePublicKey;
    }

    /**
     * @deprecated V1 (legacy) — clé de contenu dérivée de la clé Ed25519 de la
     * CA (`secretFromEd25519`) + `DomainSignature`. Émission V1 désactivée
     * dans la lib (task.md §6 Q4); conservée pour le composant AI Chat
     * (remplacé, hors maintenance — AGENTS.md). Utiliser
     * {@link generateSecretKeyV2} (clé aléatoire + inscription
     * `ajouterCleDomainesV2`).
     */
    async generateSecretKey(domains: string[]): Promise<GeneratedSecretKeyResult> {
        if(!this.millegrillePublicKey) throw new Error('Key not initialized');
        let keyInfo = await x25519.secretFromEd25519(this.millegrillePublicKey);
        let keySignature = new keymaster.DomainSignature(domains, 1, keyInfo.peer);
        await keySignature.sign(keyInfo.secret);
        let keyId = await keySignature.getKeyId();
        return { keyInfo, secret: keyInfo.secret, signature: keySignature, cle_id: keyId };
    }

    // -----------------------------------------------------------------------
    // V2 key registration (CommandeAjouterCleDomainesV2, D-028)
    // -----------------------------------------------------------------------

    /**
     * User Ed25519 signing seed (32 bytes) — used to sign the V2 `keyId`.
     * Set during worker initialization (InitializeWorkers). Must correspond to
     * the certificate signing the command message: KeyMaster verifies the keyId
     * signature against the sender certificate Ed25519 public key.
     */
    private userSigningSeed: Uint8Array | null = null;

    async setUserSigningSeed(seed: Uint8Array | null) {
        this.userSigningSeed = seed;
    }

    /**
     * X-Key (OID 1.2.3.4.7) publique d'un certificat MaitreDesCles.
     * V2 registration wraps the symmetric key to this key; the KeyMaster CA
     * decrypts it with the matching private encryption key.
     *
     * Retourne un `XKeyInput` (clé brute ou `{algo, publicKey}`) accepté par
     * `keymaster.construireCommandeAjouterCleDomainesV2`. L'accesseur générique
     * `getXKey()` (lib >= Phase 1) supporte tous les algorithmes
     * (x25519/x448/secp384r1/secp521r1); repli sur l'alias déprécié
     * `getX25519EncryptionKey()` (x25519 seulement) avec les libs antérieures —
     * à nettoyer en Phase 4 (mise à jour des pins/lockfile).
     */
    getMaitreDesClesXKey(): Uint8Array | { algo: string; publicKey: Uint8Array } {
        if(this.encryptionKeys.length === 0) throw new Error("No MaitreDesCles encryption keys are available");
        for(let encryptionKey of this.encryptionKeys) {
            if(!encryptionKey.extensions) encryptionKey.populateExtensions();
            let genericXKey = (encryptionKey as { getXKey?: () => { algo: string; publicKey: Uint8Array } | undefined }).getXKey?.();
            if(genericXKey) return { algo: genericXKey.algo, publicKey: genericXKey.publicKey };
            let xKey = encryptionKey.getX25519EncryptionKey();
            if(xKey) return xKey;
        }
        throw new Error("No MaitreDesCles certificate with an X-Key extension (OID 1.2.3.4.7) — V2 key registration unavailable");
    }

    /**
     * Build the V2 registration command wrapping `secret` to the MaitreDesCles
     * X-Key. Requires the user signing seed (setUserSigningSeed).
     *
     * Le cast `as any` sur le X-Key couvre les deux signatures de la lib:
     * `Uint8Array` (lib installée, pré-Phase 1) et `XKeyInput`
     * (`{algo, publicKey}`, lib >= Phase 1 — tous algorithmes). Retirer le
     * cast en Phase 4 (refresh lockfile vers `x25519_refact2026`).
     */
    async buildKeyCommandV2(secret: Uint8Array, domains: string[]): Promise<keymaster.CommandeAjouterCleDomainesV2> {
        if(!this.userSigningSeed) throw new Error("User signing seed not set — V2 key registration unavailable");
        let xKey = this.getMaitreDesClesXKey();
        return await keymaster.construireCommandeAjouterCleDomainesV2(secret, domains, xKey as any, this.userSigningSeed);
    }

    /**
     * V2 equivalent of generateSecretKey: random content key + registration
     * command. `cle_id` is the V2 keyId (base64url Ed25519 signature).
     */
    async generateSecretKeyV2(domains: string[]): Promise<GeneratedSecretKeyResultV2> {
        let secret = random.getRandom(32);
        let command = await this.buildKeyCommandV2(secret, domains);
        return { secret, cle_id: command.keyId, command };
    }

    

    /**
     * 
     * @param pems Arrays of pems, each pem being a certificat chain for a MaitreDesCles certificate.
     */
    async setEncryptionKeys(pems: Array<string[]>) {
        let validWrappers = [];
        for await(let wrapper of pems.map(item=>new certificates.CertificateWrapper(item))) {
            try{ 
                await wrapper.verify(this.caCertificate?.certificate); 
                validWrappers.push(wrapper);
            } catch(err) { 
                console.warn("invalid MaitreDesCles certificate, rejected"); 
            }
        }
        this.encryptionKeys = validWrappers;
    }

    async encryptMessageMgs4(cleartext: Object | string | Uint8Array, opts?: {key?: string | Uint8Array, domain?: string, keyVersion?: 1 | 2}): Promise<EncryptionResult> {
        let key = opts?.key;
        let domain = opts?.domain;

        if(typeof(key) === 'string') {
            key = multiencoding.decodeBase64Nopad(key);
        }

        let cleartextArray: Uint8Array;
        if(typeof(cleartext) === 'string') {
            cleartextArray = new TextEncoder().encode(cleartext);
        } else if(ArrayBuffer.isView(cleartext)) {
            // @ts-ignore
            cleartextArray = cleartext as Uint8Array;
        } else {
            cleartextArray = new TextEncoder().encode(JSON.stringify(cleartext));
        }

        let compression = null as null | string;
        if(cleartextArray.length > 200) {
            // Issue with deflate, incompatible with the rust version.
            //compression = 'deflate';
            //cleartextArray = deflate(cleartextArray);

            // Compress with gzip
            compression = 'gz';
            cleartextArray = gzip(cleartextArray);
        }

        let cipher = null;
        let newKey = null as any;
        let keyId = null as string | null;
        if(key) {
            // Reuse existing key
            cipher = await encryptionMgs4.getMgs4CipherWithSecret(key);
        } else if (domain) {
            if (opts?.keyVersion === 2) {
                // V2 registration (D-028): random content key wrapped to the
                // MaitreDesCles certificate X-Key (OID 1.2.3.4.7). `newKey` is
                // the CommandeAjouterCleDomainesV2 body (route it with action
                // `ajouterCleDomainesV2`), `keyId` is the V2 keyId.
                let generated = await this.generateSecretKeyV2([domain]);
                cipher = await encryptionMgs4.getMgs4CipherWithSecret(generated.secret);
                keyId = generated.cle_id;
                key = generated.secret;
                newKey = generated.command;
            } else {
                // @deprecated V1 (legacy) — clé dérivée de la CA + blobs
                // `encryptEd25519` par certificat (compat lecture récepteur).
                // Aucun appelant actif: les inscriptions de clés utilisent
                // `keyVersion: 2` ci-dessus (D-028). Conservé pour référence.
                // Ensure we have the information to generate a new encryption key.
                if(!this.millegrillePublicKey) throw new Error("MilleGrille CA key not initialized");
                if(this.encryptionKeys.length === 0) throw new Error("No system encryption keys are available");

                // Generate new key using the master key.
                let secret = await x25519.secretFromEd25519(this.millegrillePublicKey);
                cipher = await encryptionMgs4.getMgs4CipherWithSecret(secret.secret);
                
                let keySignature = new keymaster.DomainSignature([domain], 1, secret.peer);
                await keySignature.sign(cipher.key);

                let cles = await this.encryptSecretKey(secret.secret)

                keyId = await keySignature.getKeyId();
                key = secret.secret;
                newKey = {
                    signature: keySignature,
                    cles,
                };
            }
        } else {
            throw new Error('Domain must be provided');
        }
        
        let out1 = await cipher.update(cleartextArray);
        let out2 = await cipher.finalize();

        let buffers = [];
        if(out1) buffers.push(out1);
        if(out2) buffers.push(out2);
        let ciphertext = encryption.concatBuffers(buffers);

        let info: EncryptionResult = {format: 'mgs4', nonce: cipher.header, ciphertext, digest: cipher.digest} as EncryptionResult;
        if(compression) info.compression = compression;
        if(newKey && keyId) {
            info.cle_id = keyId;
            info.cle = newKey;
            info.cleSecrete = key;
        }

        return info;
    }

    async encryptMessageMgs4ToBase64(cleartext: Object | string | Uint8Array, key?: string | Uint8Array): Promise<EncryptionBase64Result> {
        let info = await this.encryptMessageMgs4(cleartext, {key});

        let infoBase64: EncryptionBase64Result = {
            format: info.format, 
            nonce: multiencoding.encodeBase64(info.nonce), 
            ciphertext_base64: multiencoding.encodeBase64(info.ciphertext),
            digest: info.digest?(multiencoding.encodeBase64(info.digest)):undefined,
            cle: info.cle,
            cle_id: info.cle_id,
            cleSecrete: info.cleSecrete,
            compression: info.compression,
        };

        return infoBase64;
    }

    /**
     * @deprecated V1 (legacy) — chiffure avec une clé de domaine V1 (signature
     * `DomainSignature` + blobs `encryptEd25519` par certificat). Le seul
     * appelant (requête RAG `ollama_relai`) est désactivé (D-032, plus de
     * backend). Les inscriptions de clés passent par `keyVersion: 2`
     * (`CommandeAjouterCleDomainesV2`). Conservé pour référence.
     */
    async encryptMessageMgs4ForDomain(cleartext: Object | string | Uint8Array, domain: string): Promise<EncryptionBase64WithEncryptedKeysResult>  {
        const info = await this.encryptMessageMgs4(cleartext, {domain});
        if(!info.cleSecrete || !info.cle) throw new Error("Secret key not provided");
        // V1-only path (per-certificate wrapped keys); V2 registration uses the
        // CommandeAjouterCleDomainesV2 body instead (encryptMessageMgs4 keyVersion: 2).
        if(!('signature' in info.cle)) throw new Error("Expected a V1 domain key signature");
        const keys = await this.encryptSecretKey(info.cleSecrete)
        const infoBase64: EncryptionBase64Result = {
            format: info.format, 
            nonce: multiencoding.encodeBase64(info.nonce), 
            ciphertext_base64: multiencoding.encodeBase64(info.ciphertext),
            digest: info.digest?(multiencoding.encodeBase64(info.digest)):undefined,
            key: {signature: info.cle.signature, keys},
            compression: info.compression,
        } as EncryptionBase64WithEncryptedKeysResult;
        return infoBase64;
    }

    /**
     * @deprecated V1 (legacy) — wrap `encryptEd25519` par certificat
     * MaitreDesCles (compatibilité de lecture côté récepteur uniquement).
     * L'inscription V2 utilise {@link buildKeyCommandV2} (entrée
     * `CommandeAjouterCleDomainesV2`). Conservé pour AI Chat (hors
     * maintenance).
     */
    async encryptSecretKey(secretKey: Uint8Array): Promise<{[key: string]: string}> {
        let cles = {} as {[key: string]: string};
        for await(let encryptionKey of this.encryptionKeys) {
            let fingerprint = encryptionKey.getPublicKey();
            let pkBytes = multiencoding.decodeHex(fingerprint);
            let newEncryptedKey = await x25519.encryptEd25519(secretKey, pkBytes);
            cles[fingerprint] = newEncryptedKey;
        }
        return cles;
    }

    async decryptMessage(format: string, key: string | Uint8Array, nonce: string | Uint8Array, ciphertext: string | Uint8Array, compression?: string | null) {
        if(format !== 'mgs4') throw new Error('Unsupported format');

        if(typeof(key) === 'string') {
            key = multiencoding.decodeBase64Nopad(key);
        }
        if(typeof(nonce) === 'string') {
            nonce = multiencoding.decodeBase64Nopad(nonce);
        }
        if(typeof(ciphertext) === 'string') {
            if(ciphertext.endsWith('=')) {
                ciphertext = multiencoding.decodeBase64(ciphertext);
            } else {
                ciphertext = multiencoding.decodeBase64Nopad(ciphertext);
            }
        }
        
        let decipher = await encryptionMgs4.getMgs4Decipher(key, nonce);
        let cleartext1 = await decipher.update(ciphertext);
        let cleartext2 = await decipher.finalize();
        let buffers = [];
        if(cleartext1) buffers.push(cleartext1);
        if(cleartext2) buffers.push(cleartext2);

        let completeBuffer = encryption.concatBuffers(buffers)

        if(compression === 'gz' || compression === 'deflate') {
            completeBuffer = inflate(completeBuffer);
        } else if(compression) {
            throw new Error('Unsupported compression format: ' + compression);
        }

        return completeBuffer;
    }

}
