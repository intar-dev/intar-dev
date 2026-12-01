//! TLS between attendees and the host: the host serves its workshop
//! certificate, and an attendee trusts exactly the certificate its invite
//! code pins. No name or chain is checked; the handshake's signature still
//! is, so a peer must hold the pinned certificate's key.

use std::sync::{Arc, Mutex};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms, ring};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error, ServerConfig, SignatureScheme};

use crate::invite::{HostIdentity, pin_of};

fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// The host's server config: its one certificate, HTTP/1.1.
pub fn server_config(identity: &HostIdentity) -> Result<ServerConfig, Error> {
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.key.clone()));
    let mut config = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(identity.certificate.clone())],
            key,
        )?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

/// An attendee's client config: only the certificate whose pin is `pin`.
pub fn client_config(pin: u64) -> Result<ClientConfig, Error> {
    let provider = provider();
    let verifier = Arc::new(PinVerifier {
        pin,
        algorithms: provider.signature_verification_algorithms,
        verified: Mutex::new(None),
    });
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}

#[derive(Debug)]
struct PinVerifier {
    pin: u64,
    algorithms: WebPkiSupportedAlgorithms,
    /// The certificate that last matched: the pin costs a third of a second,
    /// and every new connection to the host shows the same one.
    verified: Mutex<Option<Vec<u8>>>,
}

impl ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let mut verified = self
            .verified
            .lock()
            .map_err(|_| Error::General("pin cache poisoned".into()))?;
        if verified.as_deref() == Some(end_entity.as_ref()) {
            return Ok(ServerCertVerified::assertion());
        }
        if pin_of(end_entity) != self.pin {
            return Err(Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ));
        }
        *verified = Some(end_entity.to_vec());
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::{TcpListener, TcpStream};

    /// Serves `identity` once and says whether a client pinning `pin` got through.
    async fn handshake(identity: &HostIdentity, pin: u64) -> bool {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
        let address = listener.local_addr().expect("address");
        let acceptor =
            tokio_rustls::TlsAcceptor::from(Arc::new(server_config(identity).expect("server")));
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            if let Ok(mut tls) = acceptor.accept(stream).await {
                let _ = tls.write_all(b"hello").await;
                let _ = tls.shutdown().await;
            }
        });
        let connector =
            tokio_rustls::TlsConnector::from(Arc::new(client_config(pin).expect("client")));
        let stream = TcpStream::connect(address).await.expect("connect");
        let name = ServerName::try_from("intar-workshop").expect("name");
        let Ok(mut tls) = connector.connect(name, stream).await else {
            return false;
        };
        let mut got = Vec::new();
        tls.read_to_end(&mut got).await.is_ok() && got == b"hello"
    }

    #[tokio::test]
    async fn an_attendee_trusts_only_the_pinned_host() {
        let host = HostIdentity::generate().expect("host");
        let impostor = HostIdentity::generate().expect("impostor");
        let pin = host.invite().pin;
        assert!(handshake(&host, pin).await);
        // Another attendee knows the same code, but not the host's key.
        assert!(!handshake(&impostor, pin).await);
        // A certificate copied without its key fails the handshake signature.
        let stolen = HostIdentity {
            certificate: host.certificate.clone(),
            ..impostor
        };
        if server_config(&stolen).is_ok() {
            assert!(!handshake(&stolen, pin).await);
        }
    }
}
