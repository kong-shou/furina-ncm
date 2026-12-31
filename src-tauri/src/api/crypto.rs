//! NetEase Cloud Music protocol encryption: weapi / eapi / linuxapi.
//!
//! Pure Rust implementations (AES-128 + RSA-modpow) so they are deterministic and
//! unit-testable without network access.

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use md5::{Digest, Md5};
use num_bigint::BigUint;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---------------------------------------------------------------------------
// AES primitives (PKCS#7)
// ---------------------------------------------------------------------------

const BLOCK: usize = 16;

fn pkcs7_pad(data: &[u8]) -> Vec<u8> {
    let pad = BLOCK - (data.len() % BLOCK);
    let mut out = Vec::with_capacity(data.len() + pad);
    out.extend_from_slice(data);
    out.extend(std::iter::repeat(pad as u8).take(pad));
    out
}

fn pkcs7_unpad(mut data: Vec<u8>) -> Result<Vec<u8>, String> {
    if data.is_empty() || data.len() % BLOCK != 0 {
        return Err("invalid padded length".into());
    }
    let pad = *data.last().unwrap() as usize;
    if pad == 0 || pad > BLOCK || pad > data.len() {
        return Err("invalid pkcs7 padding".into());
    }
    if !data[data.len() - pad..].iter().all(|b| *b as usize == pad) {
        return Err("corrupt pkcs7 padding".into());
    }
    data.truncate(data.len() - pad);
    Ok(data)
}

pub fn aes_cbc_encrypt(key: &[u8; 16], iv: &[u8; 16], plain: &[u8]) -> Vec<u8> {
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let padded = pkcs7_pad(plain);
    let mut prev = *iv;
    let mut out = Vec::with_capacity(padded.len());
    for chunk in padded.chunks_exact(BLOCK) {
        let mut block = GenericArray::clone_from_slice(chunk);
        for i in 0..BLOCK {
            block[i] ^= prev[i];
        }
        cipher.encrypt_block(&mut block);
        out.extend_from_slice(&block);
        prev.copy_from_slice(&block);
    }
    out
}

pub fn aes_cbc_decrypt(key: &[u8; 16], iv: &[u8; 16], cipher_text: &[u8]) -> Result<Vec<u8>, String> {
    if cipher_text.is_empty() || cipher_text.len() % BLOCK != 0 {
        return Err("ciphertext length must be a positive multiple of 16".into());
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut prev = *iv;
    let mut out = Vec::with_capacity(cipher_text.len());
    for chunk in cipher_text.chunks_exact(BLOCK) {
        let cipher_block = GenericArray::clone_from_slice(chunk);
        let mut block = cipher_block;
        cipher.decrypt_block(&mut block);
        for i in 0..BLOCK {
            block[i] ^= prev[i];
        }
        out.extend_from_slice(&block);
        prev.copy_from_slice(&cipher_block);
    }
    pkcs7_unpad(out)
}

pub fn aes_ecb_encrypt(key: &[u8; 16], plain: &[u8]) -> Vec<u8> {
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let padded = pkcs7_pad(plain);
    let mut out = Vec::with_capacity(padded.len());
    for chunk in padded.chunks_exact(BLOCK) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.encrypt_block(&mut block);
        out.extend_from_slice(&block);
    }
    out
}

pub fn aes_ecb_decrypt(key: &[u8; 16], cipher_text: &[u8]) -> Result<Vec<u8>, String> {
    if cipher_text.is_empty() || cipher_text.len() % BLOCK != 0 {
        return Err("ciphertext length must be a positive multiple of 16".into());
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut out = Vec::with_capacity(cipher_text.len());
    for chunk in cipher_text.chunks_exact(BLOCK) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        out.extend_from_slice(&block);
    }
    pkcs7_unpad(out)
}

// ---------------------------------------------------------------------------
// weapi
// ---------------------------------------------------------------------------

const WEAPI_PRESET_KEY: &[u8; 16] = b"0CoJUm6Qyw8W8jud";
const WEAPI_IV: &[u8; 16] = b"0102030405060708";
const WEAPI_PUBKEY_EXP: &str = "010001";
const WEAPI_PUBKEY_MOD: &str = "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7";
const WEAPI_KEY_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WeapiPayload {
    pub params: String,
    #[serde(rename = "encSecKey")]
    pub enc_sec_key: String,
}

fn modpow(base: &BigUint, exp: &BigUint, modulus: &BigUint) -> BigUint {
    let mut result = BigUint::from(1u8);
    let mut b = base % modulus;
    let mut e = exp.clone();
    let two = BigUint::from(2u8);
    while e > BigUint::from(0u8) {
        if (&e % &two) == BigUint::from(1u8) {
            result = (result * &b) % modulus;
        }
        e >>= 1u32;
        b = (&b * &b) % modulus;
    }
    result
}

fn rsa_encrypt_key(secret_key: &str) -> String {
    // libmpv-free pure BigUint RSA: reverse(secret_key) as big-endian integer, pow(e, n).
    let secret = secret_key.as_bytes();
    let reversed: Vec<u8> = secret.iter().rev().copied().collect();
    let m = BigUint::from_bytes_be(&reversed);
    let e = BigUint::from_bytes_be(&hex::decode(WEAPI_PUBKEY_EXP).unwrap_or_default());
    let n = BigUint::from_bytes_be(&hex::decode(WEAPI_PUBKEY_MOD).unwrap_or_default());
    let c = modpow(&m, &e, &n);
    let mut hex_str = c.to_str_radix(16);
    while hex_str.len() < 256 {
        hex_str.insert(0, '0');
    }
    hex_str
}

fn random_secret_key() -> String {
    let mut rng = rand::thread_rng();
    (0..16)
        .map(|_| {
            let idx = rng.gen_range(0..WEAPI_KEY_ALPHABET.len());
            WEAPI_KEY_ALPHABET[idx] as char
        })
        .collect()
}

/// Encrypt with a caller-provided 16-char second-stage key (useful for tests/vector checks).
pub fn weapi_encrypt_with_key(params: &Value, secret_key: &str) -> WeapiPayload {
    let plain = serde_json::to_vec(params).unwrap_or_else(|_| b"{}".to_vec());
    let first = aes_cbc_encrypt(WEAPI_PRESET_KEY, WEAPI_IV, &plain);
    let first_b64 = B64.encode(first);
    let key_bytes: Vec<u8> = secret_key.as_bytes().iter().copied().take(16).collect();
    let mut key_arr = [b'0'; 16];
    key_arr[..key_bytes.len()].copy_from_slice(&key_bytes);
    let second = aes_cbc_encrypt(&key_arr, WEAPI_IV, first_b64.as_bytes());
    WeapiPayload {
        params: B64.encode(second),
        enc_sec_key: rsa_encrypt_key(secret_key),
    }
}

pub fn weapi_encrypt(params: &Value) -> WeapiPayload {
    weapi_encrypt_with_key(params, &random_secret_key())
}

/// Test/helper: decrypt `params` using `secret_key` (reverse of `weapi_encrypt_with_key`).
pub fn weapi_decrypt_params(params_b64: &str, secret_key: &str) -> Result<Value, String> {
    let key_bytes: Vec<u8> = secret_key.as_bytes().iter().copied().take(16).collect();
    let mut key_arr = [b'0'; 16];
    key_arr[..key_bytes.len()].copy_from_slice(&key_bytes);
    let second = B64.decode(params_b64).map_err(|e| e.to_string())?;
    let first = aes_cbc_decrypt(&key_arr, WEAPI_IV, &second)?;
    let first_str = String::from_utf8(first).map_err(|e| e.to_string())?;
    let first_raw = B64.decode(first_str.trim()).map_err(|e| e.to_string())?;
    let plain = aes_cbc_decrypt(WEAPI_PRESET_KEY, WEAPI_IV, &first_raw)?;
    serde_json::from_slice(&plain).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// eapi
// ---------------------------------------------------------------------------

const EAPI_KEY: &[u8; 16] = b"e82ckenh8dichen8";
const EAPI_SEPARATOR: &str = "-36cd479b6b5-";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EapiPayload {
    pub params: String,
}

pub fn md5_hex(data: &[u8]) -> String {
    let digest = Md5::digest(data);
    hex::encode(digest)
}

/// Build the eapi encrypted form: `AES-ECB(md5-bound payload)` hex-uppercase.
pub fn eapi_encrypt(api_path: &str, params: &Value) -> EapiPayload {
    let json = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
    let message = format!("nobody{}use{}md5forencrypt", api_path, json);
    let digest = md5_hex(message.as_bytes());
    let plain = format!("{api_path}{EAPI_SEPARATOR}{json}{EAPI_SEPARATOR}{digest}");
    let encrypted = aes_ecb_encrypt(EAPI_KEY, plain.as_bytes());
    EapiPayload {
        params: hex::encode_upper(encrypted),
    }
}

pub fn eapi_decrypt(params_hex: &str) -> Result<String, String> {
    let raw = hex::decode(params_hex).map_err(|e| e.to_string())?;
    let plain = aes_ecb_decrypt(EAPI_KEY, &raw)?;
    String::from_utf8(plain).map_err(|e| e.to_string())
}

/// Decrypt an eapi response body when the server echoes an encrypted `params` field.
pub fn eapi_decrypt_value(body: &Value) -> Option<Value> {
    if let Some(params) = body.get("params").and_then(|v| v.as_str()) {
        if let Ok(plain) = eapi_decrypt(params) {
            return serde_json::from_str(&plain).ok();
        }
    }
    if body.is_object() {
        return Some(body.clone());
    }
    None
}

// ---------------------------------------------------------------------------
// linuxapi
// ---------------------------------------------------------------------------

const LINUXAPI_KEY: &[u8; 16] = b"rFgB&h#%2?^eDg:Q";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LinuxApiPayload {
    pub eparams: String,
}

pub fn linuxapi_encrypt(url: &str, params: &Value) -> LinuxApiPayload {
    let body = serde_json::json!({
        "method": "POST",
        "url": url,
        "params": params,
    });
    let plain = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let encrypted = aes_ecb_encrypt(LINUXAPI_KEY, &plain);
    LinuxApiPayload {
        eparams: hex::encode_upper(encrypted),
    }
}

pub fn linuxapi_decrypt(eparams_hex: &str) -> Result<Value, String> {
    let raw = hex::decode(eparams_hex).map_err(|e| e.to_string())?;
    let plain = aes_ecb_decrypt(LINUXAPI_KEY, &raw)?;
    serde_json::from_slice(&plain).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn aes_cbc_roundtrip_multiblock() {
        let key = b"0123456789abcdef";
        let iv = b"fedcba9876543210";
        let plain = b"FurinaNCM weapi payload with more than one AES block of data";
        let enc = aes_cbc_encrypt(key, iv, plain);
        assert_eq!(enc.len() % 16, 0);
        let dec = aes_cbc_decrypt(key, iv, &enc).unwrap();
        assert_eq!(dec, plain);
    }

    #[test]
    fn aes_ecb_roundtrip() {
        let key = b"e82ckenh8dichen8";
        let plain = b"{\"id\":123456,\"level\":\"lossless\"}";
        let enc = aes_ecb_encrypt(key, plain);
        let dec = aes_ecb_decrypt(key, &enc).unwrap();
        assert_eq!(dec, plain);
    }

    #[test]
    fn weapi_encrypts_and_decrypts_roundtrip() {
        let params = json!({"ids": "[347230]", "level": "exhigh", "timestamp": 1700000000000u64});
        let payload = weapi_encrypt_with_key(&params, "AbCdEfGh12345678");
        // encSecKey is always 256 lowercase hex chars (1024-bit RSA block)
        assert_eq!(payload.enc_sec_key.len(), 256);
        assert!(payload.enc_sec_key.chars().all(|c| c.is_ascii_hexdigit()));
        let decrypted = weapi_decrypt_params(&payload.params, "AbCdEfGh12345678").unwrap();
        assert_eq!(decrypted, params);
    }

    #[test]
    fn weapi_random_key_produces_distinct_params() {
        let params = json!({"csrf_token": ""});
        let a = weapi_encrypt(&params);
        let b = weapi_encrypt(&params);
        assert_ne!(a.params, b.params);
        assert_eq!(a.enc_sec_key.len(), 256);
    }

    #[test]
    fn eapi_roundtrip_contains_digest_and_separator() {
        let params = json!({"ids": "[347230]", "level": "hires"});
        let payload = eapi_encrypt("/api/song/enhance/player/url/v1", &params);
        assert!(payload.params.chars().all(|c| c.is_ascii_hexdigit()));
        let plain = eapi_decrypt(&payload.params).unwrap();
        let parts: Vec<&str> = plain.split(EAPI_SEPARATOR).collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "/api/song/enhance/player/url/v1");
        assert_eq!(parts[1], serde_json::to_string(&params).unwrap());
        let expected = md5_hex(
            format!(
                "nobody/api/song/enhance/player/url/v1use{}md5forencrypt",
                serde_json::to_string(&params).unwrap()
            )
            .as_bytes(),
        );
        assert_eq!(parts[2], expected);
    }

    #[test]
    fn linuxapi_roundtrip() {
        let params = json!({"trackId": 42, "like": "true"});
        let payload = linuxapi_encrypt("https://music.163.com/api/v1/artist/songs", &params);
        let dec = linuxapi_decrypt(&payload.eparams).unwrap();
        assert_eq!(dec["method"], "POST");
        assert_eq!(dec["url"], "https://music.163.com/api/v1/artist/songs");
        assert_eq!(dec["params"], params);
    }
}