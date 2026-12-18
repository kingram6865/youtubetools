CREATE TABLE public_ip_authorization (
    objid           BIGINT NOT NULL AUTO_INCREMENT,
    entry_date      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ip_history_id   BIGINT NOT NULL,
    api_key_env     VARCHAR(128) NOT NULL,
    required_date   DATETIME DEFAULT NULL,
    restored_date   DATETIME DEFAULT NULL,
    PRIMARY KEY (objid),
    UNIQUE KEY idx_ip_key (ip_history_id, api_key_env),
    FOREIGN KEY (ip_history_id) REFERENCES public_ip_history (objid)
);
